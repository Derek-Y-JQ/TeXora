'use strict';
/**
 * TeXora E2E Suite — Tier 1 (Happy Path): Core Compiler Pipeline
 * Covers 10 features: F2.3, F2.4, F2.5, F2.6, F2.7, F2.8, F2.9, F2.10, F2.15, F2.16 (51 tests).
 *
 * Strictly opaque-box: exercises only public module APIs, real filesystem trees,
 * and real executable fake TeX shims spawned via `run.js` (zero `execute` overrides,
 * zero internal monkey-patching).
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
  loadModule
} = require('../harness/workspace');
const {
  assertValidPdf,
  assertValidDvi,
  assertValidPs,
  findInvocations,
  assertArgBeforeDoc,
  assertNoTempConsoleLogs,
  waitForCondition
} = require('../harness/assertions');

const {
  Compiler,
  parseLatexLog,
  splitArgs
} = loadModule('electron/lib/compiler.js');
const {
  shellEscapeEnabled,
  trustShellEscape,
  detectSpecialPackages
} = loadModule('electron/lib/code-tools.js');
const { run } = loadModule('electron/lib/run.js');

const SIMPLE_DOC = '\\documentclass{article}\n\\begin{document}\nHello TeXora.\n\\end{document}\n';
const PREAMBLE_DOC = '\\documentclass{article}\n\\usepackage{amsmath}\n\\newcommand{\\foo}{bar}\n\\begin{document}\nHello $x^2$.\n\\end{document}\n';
const SAMPLE_BIB = '@article{k1,\n  author = {Knuth, Donald},\n  title = {The TeXbook},\n  year = {1984}\n}\n';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function safeDisposeWorkspace(ws) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await ws.dispose();
      return;
    } catch {
      await sleep(60);
    }
  }
}

/**
 * Shared opaque-box scenario helper with guaranteed cleanup of watchers,
 * env vars, fake toolchain dir, and temp workspace dir.
 */
async function withCompilerScenario(opts, fn) {
  const {
    preset = 'texlive-full',
    toolchainOpts = {},
    config = {},
    projectSubdir = 'project',
    files = { 'main.tex': SIMPLE_DOC },
    settingsPatch = {},
    seedSettings,
    isolatePath = false,
    extraEnv,
    precompile = false,
    settleBgMs = 0
  } = opts || {};

  const toolchain = createFakeToolchain({
    preset,
    ...toolchainOpts,
    config
  });
  const ws = await createTestWorkspace({ projectSubdir, files });
  let env = null;
  try {
    const mergedSettings = {
      'build.precompilePreamble': precompile,
      ...settingsPatch
    };
    env = await createHeadlessCompilerEnv({
      projectDir: ws.projectDir,
      userDataDir: ws.userDataDir,
      fallbackCacheRoot: ws.fallbackCacheRoot,
      toolchain,
      settingsPatch: mergedSettings,
      seedSettings,
      isolatePath,
      extraEnv
    });
    return await fn({ toolchain, ws, env, ...env });
  } finally {
    if (env) env.dispose();
    if (settleBgMs > 0) await sleep(settleBgMs);
    toolchain.dispose();
    await safeDisposeWorkspace(ws);
  }
}

function listFmtFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  try {
    return fs.readdirSync(dir).filter((f) => /^texora-fmt-[a-z]+-[0-9a-f]+\.fmt$/i.test(f)).sort();
  } catch {
    return [];
  }
}

const tests = [
  // =========================================================================
  // F2.3 — DVI Toolchains (latex -> dvipdfmx / dvips -> ps2pdf, uplatex) & latexmk $pdf_mode
  // =========================================================================
  {
    id: 'F2.3-T1-01',
    feature: 'F2.3',
    features: ['F2.3'],
    name: 'latex-dvipdfmx recipe executes latex (.dvi) then dvipdfmx (.pdf) and copies rootPdf',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'latex-dvipdfmx', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true, got ${JSON.stringify({ ok: res.ok, code: res.code, failedStep: res.failedStep, tail: res.transcriptTail })}`);
        const trace = toolchain.readTrace();
        const latexCalls = findInvocations(trace, 'latex');
        const dvipdfmxCalls = findInvocations(trace, 'dvipdfmx');
        assert.ok(latexCalls.length >= 1, 'expected at least one latex invocation');
        assert.ok(dvipdfmxCalls.length >= 1, 'expected at least one dvipdfmx invocation');
        assert.ok(
          latexCalls[0].seq < dvipdfmxCalls[0].seq,
          `expected latex (seq=${latexCalls[0].seq}) before dvipdfmx (seq=${dvipdfmxCalls[0].seq})`
        );
        const dviPath = path.join(res.cacheDirectory || path.join(projectDir, '.latex_cache'), 'main.dvi');
        assertValidDvi(dviPath, 'F2.3-T1-01 DVI');
        assertValidPdf(res.pdf, 'F2.3-T1-01 output PDF');
        assertValidPdf(res.rootPdf || path.join(projectDir, 'main.pdf'), 'F2.3-T1-01 root PDF');
      });
    }
  },
  {
    id: 'F2.3-T1-02',
    feature: 'F2.3',
    features: ['F2.3'],
    name: 'latex-dvips recipe executes latex -> dvips (.ps) -> ps2pdf/gs (.pdf)',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{pstricks}\n\\begin{document}\nPSTricks figure.\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'latex-dvips', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true, got ${JSON.stringify({ ok: res.ok, failedStep: res.failedStep, tail: res.transcriptTail })}`);
        const trace = toolchain.readTrace();
        const latexCalls = findInvocations(trace, 'latex');
        const dvipsCalls = findInvocations(trace, 'dvips');
        const ps2pdfCalls = findInvocations(trace, /^(?:ps2pdf|gs)$/);
        assert.ok(latexCalls.length >= 1, 'expected latex invocation');
        assert.ok(dvipsCalls.length >= 1, 'expected dvips invocation');
        assert.ok(ps2pdfCalls.length >= 1, 'expected ps2pdf or gs invocation');
        assert.ok(latexCalls[0].seq < dvipsCalls[0].seq, 'latex must precede dvips');
        assert.ok(dvipsCalls[0].seq < ps2pdfCalls[0].seq, 'dvips must precede ps2pdf/gs');
        const cache = res.cacheDirectory || path.join(projectDir, '.latex_cache');
        assertValidDvi(path.join(cache, 'main.dvi'), 'F2.3-T1-02 DVI');
        assertValidPs(path.join(cache, 'main.ps'), 'F2.3-T1-02 PS');
        assertValidPdf(res.pdf, 'F2.3-T1-02 PDF');
      });
    }
  },
  {
    id: 'F2.3-T1-03',
    feature: 'F2.3',
    features: ['F2.3'],
    name: 'uplatex Japanese DVI toolchain runs uplatex then dvipdfmx to produce valid PDF',
    run: async () => {
      await withCompilerScenario({
        preset: 'japanese-ptex',
        files: { 'main.tex': '\\documentclass{ujarticle}\n\\begin{document}\n日本語テスト。\n\\end{document}\n' },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build({ engine: 'uplatex' });
        assert.equal(res.ok, true, `expected ok=true for uplatex, got ${JSON.stringify({ ok: res.ok, failedStep: res.failedStep, tail: res.transcriptTail })}`);
        const trace = toolchain.readTrace();
        const upCalls = findInvocations(trace, 'uplatex');
        const dviCalls = findInvocations(trace, 'dvipdfmx');
        assert.ok(upCalls.length >= 1, 'expected uplatex invocation');
        assert.ok(dviCalls.length >= 1, 'expected dvipdfmx invocation after uplatex');
        assert.ok(upCalls[0].seq < dviCalls[0].seq, 'uplatex must run before dvipdfmx');
        assertValidPdf(res.pdf, 'F2.3-T1-03 PDF');
      });
    }
  },
  {
    id: 'F2.3-T1-04',
    feature: 'F2.3',
    features: ['F2.3'],
    name: '.latexmkrc with $pdf_mode = 3 is NOT overridden by forced -xelatex/-lualatex/-pdf flags',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { failIfEngineFlagOverridesRc: true },
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': '$pdf_mode = 3;\n$dvipdf = "dvipdfmx %O -o %D %S";\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true when .latexmkrc sets $pdf_mode=3, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        const calls = findInvocations(toolchain.readTrace(), 'latexmk');
        assert.equal(calls.length, 1, 'expected exactly one latexmk invocation');
        const argv = calls[0].argv;
        assert.ok(!argv.includes('-xelatex'), `latexmk must not force -xelatex when .latexmkrc sets $pdf_mode; argv=${JSON.stringify(argv)}`);
        assert.ok(!argv.includes('-lualatex'), `latexmk must not force -lualatex when .latexmkrc sets $pdf_mode; argv=${JSON.stringify(argv)}`);
        assert.ok(!argv.includes('-pdf'), `latexmk must not force -pdf when .latexmkrc sets $pdf_mode; argv=${JSON.stringify(argv)}`);
        assertValidPdf(res.pdf, 'F2.3-T1-04 PDF');
      });
    }
  },
  {
    id: 'F2.3-T1-05',
    feature: 'F2.3',
    features: ['F2.3'],
    name: 'Explicit build.recipe overrides build.engine (fixes actualRecipe bug)',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.recipe': 'latex-dvipdfmx' }
      }, async ({ toolchain, compiler, store }) => {
        const res1 = await compiler.build();
        assert.equal(res1.ok, true, `expected ok=true for recipe=latex-dvipdfmx, got ${JSON.stringify({ ok: res1.ok, tail: res1.transcriptTail })}`);
        const trace1 = toolchain.readTrace();
        assert.ok(findInvocations(trace1, 'latex').length >= 1, 'recipe=latex-dvipdfmx must invoke latex');
        assert.ok(findInvocations(trace1, 'dvipdfmx').length >= 1, 'recipe=latex-dvipdfmx must invoke dvipdfmx');
        assert.equal(findInvocations(trace1, 'pdflatex').length, 0, 'recipe=latex-dvipdfmx must NOT invoke pdflatex');

        toolchain.clearTrace();
        store.set('build.recipe', 'xelatex');
        const res2 = await compiler.build();
        assert.equal(res2.ok, true, `expected ok=true for recipe=xelatex, got ${JSON.stringify({ ok: res2.ok, tail: res2.transcriptTail })}`);
        const trace2 = toolchain.readTrace();
        assert.ok(findInvocations(trace2, 'xelatex').length >= 1, 'recipe=xelatex must invoke xelatex');
        assert.equal(findInvocations(trace2, 'pdflatex').length, 0, 'recipe=xelatex must NOT invoke build.engine=pdflatex');
      });
    }
  },
  {
    id: 'F2.3-T1-06',
    feature: 'F2.3',
    features: ['F2.3'],
    name: 'src/js/ribbon.js engine menu exposes latex-dvipdfmx & latex-dvips without .slice(0, 5) truncation',
    run: async () => {
      const ribbonSrc = await fsp.readFile(path.join(REPO_ROOT, 'src', 'js', 'ribbon.js'), 'utf8');
      assert.ok(
        ribbonSrc.includes('latex-dvipdfmx') && ribbonSrc.includes('latex-dvips'),
        'src/js/ribbon.js must expose both latex-dvipdfmx and latex-dvips engine options'
      );
      assert.ok(
        !/MENUS\.build\(\)\.slice\(\s*0\s*,\s*5\s*\)/.test(ribbonSrc),
        'src/js/ribbon.js must NOT truncate MENUS.engine() with hardcoded .slice(0, 5)'
      );
    }
  },

  // =========================================================================
  // F2.4 — Subdirectory Mirroring for \include
  // =========================================================================
  {
    id: 'F2.4-T1-01',
    feature: 'F2.4',
    features: ['F2.4'],
    name: 'Single-level \\include{chapters/ch1} mirrors chapters/ into .latex_cache and builds cleanly',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{book}\n\\begin{document}\n\\include{chapters/ch1}\n\\end{document}\n',
          'chapters/ch1.tex': '\\chapter{Introduction}\nHello chapter 1.\n'
        },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true with \\include{chapters/ch1}, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        const subAux = path.join(projectDir, '.latex_cache', 'chapters', 'ch1.aux');
        assert.ok(fs.existsSync(subAux), `expected mirrored sub-aux at ${subAux}`);
        assertValidPdf(res.pdf, 'F2.4-T1-01 PDF');
      });
    }
  },
  {
    id: 'F2.4-T1-02',
    feature: 'F2.4',
    features: ['F2.4'],
    name: 'Deeply nested \\include{part1/sec2/sub3/body} and \\includeonly mirror full directory tree',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex':
            '\\documentclass{book}\n' +
            '\\includeonly{part1/sec2/sub3/body}\n' +
            '\\begin{document}\n' +
            '\\include{part1/sec2/sub3/body}\n' +
            '\\end{document}\n',
          'part1/sec2/sub3/body.tex': '\\section{Deep}\nNested content.\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true for deeply nested \\include, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        const deepAux = path.join(projectDir, '.latex_cache', 'part1', 'sec2', 'sub3', 'body.aux');
        assert.ok(fs.existsSync(deepAux), `expected deep sub-aux at ${deepAux}`);
        assertValidPdf(res.pdf, 'F2.4-T1-02 PDF');
      });
    }
  },
  {
    id: 'F2.4-T1-03',
    feature: 'F2.4',
    features: ['F2.4'],
    name: 'Subdirectory mirroring is preserved after switching to ASCII fallback cache',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        projectSubdir: '第1章论文',
        config: { nonAsciiErrorMode: 'putenv' },
        files: {
          'main.tex': '\\documentclass{book}\n\\begin{document}\n\\include{chapters/ch1}\n\\end{document}\n',
          'chapters/ch1.tex': '\\chapter{绪论}\n正文。\n'
        },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true after ASCII fallback with \\include, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        assert.equal(res.cacheFallback, true, 'expected cacheFallback=true');
        assert.ok(!/[^\x20-\x7e]/.test(res.cacheDirectory), `expected ASCII cacheDirectory, got ${res.cacheDirectory}`);
        const fallbackSubAux = path.join(res.cacheDirectory, 'chapters', 'ch1.aux');
        assert.ok(fs.existsSync(fallbackSubAux), `expected mirrored chapters/ch1.aux inside ASCII cache at ${fallbackSubAux}`);
        assertValidPdf(res.pdf, 'F2.4-T1-03 PDF');
      });
    }
  },
  {
    id: 'F2.4-T1-04',
    feature: 'F2.4',
    features: ['F2.4'],
    name: 'Recursive cleanPlan(false) and clean(false) remove nested sub-.aux inside .latex_cache while preserving sources',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{book}\n\\begin{document}\n\\include{chapters/ch1}\n\\end{document}\n',
          'chapters/ch1.tex': '\\chapter{One}\nText.\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `build failed before clean check: ${res.transcriptTail}`);
        const subAux = path.join(projectDir, '.latex_cache', 'chapters', 'ch1.aux');
        assert.ok(fs.existsSync(subAux), 'precondition: chapters/ch1.aux must exist in .latex_cache');

        const plan = compiler.cleanPlan(false);
        assert.equal(plan.ok, true);
        assert.ok(
          plan.files.some((f) => path.resolve(f.file) === path.resolve(subAux)),
          `cleanPlan(false) must include nested ${subAux}; got ${JSON.stringify(plan.files.map((f) => f.file))}`
        );

        const cleaned = compiler.clean(false);
        assert.equal(cleaned.ok, true);
        assert.equal(fs.existsSync(subAux), false, 'clean(false) must remove .latex_cache/chapters/ch1.aux');
        assert.equal(fs.existsSync(path.join(projectDir, 'chapters', 'ch1.tex')), true, 'source chapters/ch1.tex must remain intact');
        assert.equal(fs.existsSync(path.join(projectDir, 'main.tex')), true, 'source main.tex must remain intact');
      });
    }
  },
  {
    id: 'F2.4-T1-05',
    feature: 'F2.4',
    features: ['F2.4'],
    name: 'fastIncremental hashes \\@input sub-.aux files and runs pass 2 when sub-.aux changes on pass 1',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { mutateSubAuxOnPass1: true },
        files: {
          'main.tex': '\\documentclass{book}\n\\begin{document}\n\\include{chapters/ch1}\nSee \\ref{sub:chapters/ch1:stable}.\n\\end{document}\n',
          'chapters/ch1.tex': '\\chapter{One}\n\\label{sub:chapters/ch1:stable}\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ toolchain, compiler }) => {
        // First build primes the cache so chapters/ch1.aux exists
        const prime = await compiler.build({ fastIncremental: true });
        assert.equal(prime.ok, true, `prime build failed: ${prime.transcriptTail}`);
        toolchain.clearTrace();
        toolchain.resetPassState();

        // Second build with mutateSubAuxOnPass1 changes chapters/ch1.aux on pass 1
        // while main.aux still only contains \@input{chapters/ch1.aux}.
        const res = await compiler.build({ fastIncremental: true });
        assert.equal(res.ok, true, `incremental build failed: ${res.transcriptTail}`);
        const passes = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(
          passes.length >= 2,
          `expected >= 2 passes when \\@input sub-.aux changed on pass 1, got ${passes.length}`
        );
      });
    }
  },

  // =========================================================================
  // F2.5 — -shell-escape & -output-directory Compatibility
  // =========================================================================
  {
    id: 'F2.5-T1-01',
    feature: 'F2.5',
    features: ['F2.5'],
    name: 'build.shellEscape = "always" injects -shell-escape before docArg for minted project',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{minted}\n\\begin{document}\n\\begin{minted}{python}\nprint(1)\n\\end{minted}\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.shellEscape': 'always' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true with shellEscape=always, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        const calls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls.length >= 1, 'expected pdflatex invocation');
        assertArgBeforeDoc(calls[0], '-shell-escape', 'F2.5-T1-01');
        assertValidPdf(res.pdf, 'F2.5-T1-01 PDF');
      });
    }
  },
  {
    id: 'F2.5-T1-02',
    feature: 'F2.5',
    features: ['F2.5'],
    name: 'Per-project trustShellEscape under build.shellEscape = "ask" enables -shell-escape for minted',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{minted}\n\\begin{document}\nCode.\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.shellEscape': 'ask' }
      }, async ({ toolchain, compiler, store, projectDir }) => {
        assert.equal(shellEscapeEnabled(store, projectDir), false, 'untrusted project must initially return false');
        trustShellEscape(store, projectDir);
        assert.equal(shellEscapeEnabled(store, projectDir), true, 'trusted project must return true');

        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true after trustShellEscape, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        const calls = findInvocations(toolchain.readTrace(), 'xelatex');
        assert.ok(calls.length >= 1);
        assertArgBeforeDoc(calls[0], '-shell-escape', 'F2.5-T1-02');
        assertValidPdf(res.pdf, 'F2.5-T1-02 PDF');
      });
    }
  },
  {
    id: 'F2.5-T1-03',
    feature: 'F2.5',
    features: ['F2.5'],
    name: 'build.outputMode = "inplace" compiles without -output-directory and handles self-copy safely',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { requireInplace: true },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.outputMode': 'inplace',
          'build.pdfInRoot': true
        }
      }, async ({ toolchain, compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true in inplace mode, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        const calls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls.length >= 1);
        for (const call of calls) {
          assert.ok(
            !call.argv.some((a) => /^--?out(?:put-)?dir(?:ectory)?(?:=|$)/.test(a)),
            `inplace mode must omit -output-directory; argv=${JSON.stringify(call.argv)}`
          );
        }
        const rootPdf = path.join(projectDir, 'main.pdf');
        assert.equal(path.resolve(res.pdf), path.resolve(rootPdf), 'inplace PDF must live in project root');
        assertValidPdf(rootPdf, 'F2.5-T1-03 inplace PDF');
      });
    }
  },
  {
    id: 'F2.5-T1-04',
    feature: 'F2.5',
    features: ['F2.5'],
    name: 'build.cacheDir = "." or "" is treated as inplace mode with safe cleanPlan(false)',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { requireInplace: true },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.cacheDir': '.' }
      }, async ({ toolchain, compiler, store, projectDir }) => {
        const res1 = await compiler.build();
        assert.equal(res1.ok, true, `expected ok=true for cacheDir=".", got ${JSON.stringify({ ok: res1.ok, tail: res1.transcriptTail })}`);
        const calls1 = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls1.length >= 1);
        assert.ok(
          !calls1[0].argv.some((a) => /^--?output-directory/.test(a)),
          `cacheDir="." must compile inplace without -output-directory; argv=${JSON.stringify(calls1[0].argv)}`
        );
        const plan = compiler.cleanPlan(false);
        assert.equal(plan.ok, true);
        assert.ok(plan.files.some((f) => path.basename(f.file) === 'main.aux'), 'cleanPlan(false) should include main.aux');
        assert.ok(!plan.files.some((f) => path.basename(f.file) === 'main.tex'), 'cleanPlan(false) must NEVER include main.tex');

        toolchain.clearTrace();
        store.set('build.cacheDir', '');
        const res2 = await compiler.build();
        assert.equal(res2.ok, true, `expected ok=true for cacheDir="", got ${JSON.stringify({ ok: res2.ok, tail: res2.transcriptTail })}`);
        const calls2 = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(!calls2[0].argv.some((a) => /^--?output-directory/.test(a)), 'cacheDir="" must compile inplace');
        assertValidPdf(path.join(projectDir, 'main.pdf'), 'F2.5-T1-04 PDF');
      });
    }
  },
  {
    id: 'F2.5-T1-05',
    feature: 'F2.5',
    features: ['F2.5'],
    name: 'build.outputMode = "auto" switches to inplace for output-dir-sensitive pythontex package',
    run: async () => {
      const pythontexDoc = '\\documentclass{article}\n\\usepackage{pythontex}\n\\begin{document}\nPythonTeX.\n\\end{document}\n';
      const detected = detectSpecialPackages(pythontexDoc);
      assert.ok(detected.shellEscape.includes('pythontex'), 'detectSpecialPackages must report pythontex in shellEscape');
      assert.ok(detected.outputDirSensitive.includes('pythontex'), 'detectSpecialPackages must report pythontex in outputDirSensitive');

      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': pythontexDoc },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.outputMode': 'auto',
          'build.shellEscape': 'always'
        }
      }, async ({ toolchain, compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true for pythontex in outputMode=auto, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        const calls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls.length >= 1);
        assert.equal(
          path.resolve(calls[0].outDir),
          path.resolve(projectDir),
          `pythontex under outputMode=auto must compile inplace (outDir=${calls[0].outDir}, projectDir=${projectDir})`
        );
        assertValidPdf(res.pdf, 'F2.5-T1-05 PDF');
      });
    }
  },

  // =========================================================================
  // F2.6 — Non-ASCII / Space Path Fallback
  // =========================================================================
  {
    id: 'F2.6-T1-01',
    feature: 'F2.6',
    features: ['F2.6'],
    name: 'Non-ASCII path triggering putenv(TEXMF_OUTPUT_DIRECTORY) falls back to ASCII cache and succeeds',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        projectSubdir: '中文项目_第1题',
        config: { nonAsciiErrorMode: 'putenv' },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true after putenv fallback, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        assert.equal(res.cacheFallback, true, 'expected cacheFallback=true');
        assert.ok(!/[^\x20-\x7e]/.test(res.cacheDirectory), `fallback cache must be pure ASCII: ${res.cacheDirectory}`);
        assertValidPdf(res.pdf, 'F2.6-T1-01 fallback PDF');
        assertValidPdf(res.rootPdf || path.join(projectDir, 'main.pdf'), 'F2.6-T1-01 root PDF');
      });
    }
  },
  {
    id: 'F2.6-T1-02',
    feature: 'F2.6',
    features: ['F2.6'],
    name: 'MiKTeX non-putenv Unicode path error triggers ASCII cache fallback and succeeds',
    run: async () => {
      await withCompilerScenario({
        preset: 'miktex-full',
        projectSubdir: '论文测试',
        config: { nonAsciiErrorMode: 'miktex-unicode' },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true after MiKTeX Unicode path fallback, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        assert.equal(res.cacheFallback, true, 'expected cacheFallback=true');
        assert.ok(!/[^\x20-\x7e]/.test(res.cacheDirectory), `fallback cache must be pure ASCII: ${res.cacheDirectory}`);
        assertValidPdf(res.pdf, 'F2.6-T1-02 PDF');
      });
    }
  },
  {
    id: 'F2.6-T1-03',
    feature: 'F2.6',
    features: ['F2.6'],
    name: 'Mid-build Biber non-ASCII path error triggers ASCII cache fallback, migrates artifacts, and succeeds',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        projectSubdir: '中文项目_biber',
        config: { biberNonAsciiError: true },
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{refs.bib}\n\\begin{document}\nSee \\cite{k1}.\n\\printbibliography\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true after mid-build biber fallback, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        assert.equal(res.cacheFallback, true, 'expected cacheFallback=true');
        const biberCalls = findInvocations(toolchain.readTrace(), 'biber');
        assert.ok(biberCalls.length >= 2, `expected biber initial failure + ASCII retry, got ${biberCalls.length}`);
        const succeededBiber = biberCalls.find((c) => c.exitCode === 0);
        assert.ok(succeededBiber, 'expected a succeeding biber retry invocation');
        assert.ok(!/[^\x20-\x7e]/.test(succeededBiber.outDir), `retried biber outDir must be pure ASCII: ${succeededBiber.outDir}`);
        assertValidPdf(res.pdf, 'F2.6-T1-03 PDF');
      });
    }
  },
  {
    id: 'F2.6-T1-04',
    feature: 'F2.6',
    features: ['F2.6'],
    name: 'Space-containing directory triggers spaceless ASCII cache fallback and succeeds',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        projectSubdir: 'My Thesis 2026',
        config: { nonAsciiErrorMode: 'space-path' },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true after space-path fallback, got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        assert.equal(res.cacheFallback, true, 'expected cacheFallback=true');
        assert.ok(!/\s/.test(res.cacheDirectory), `fallback cacheDirectory must contain no spaces: ${res.cacheDirectory}`);
        assertValidPdf(res.pdf, 'F2.6-T1-04 PDF');
      });
    }
  },
  {
    id: 'F2.6-T1-05',
    feature: 'F2.6',
    features: ['F2.6'],
    name: 'ASCII fallback cache sticks across subsequent builds and fresh Compiler.loadExisting()',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        projectSubdir: '中文持久化缓存',
        config: { nonAsciiErrorMode: 'putenv' },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ toolchain, compiler, store, project, tex, fallbackCacheRoot }) => {
        const res1 = await compiler.build();
        assert.equal(res1.ok, true, `first build failed: ${res1.transcriptTail}`);
        assert.equal(res1.cacheFallback, true);

        toolchain.clearTrace();
        const res2 = await compiler.build();
        assert.equal(res2.ok, true, `second build failed: ${res2.transcriptTail}`);
        const trace2 = toolchain.readTrace();
        assert.ok(trace2.every((e) => e.exitCode === 0), `second build should hit ASCII cache immediately with 0 failed steps; trace=${JSON.stringify(trace2.map((e) => ({ tool: e.tool, exitCode: e.exitCode, outDir: e.outDir })))}`);

        const freshCompiler = new Compiler({
          store,
          project,
          tex,
          history: null,
          fallbackCacheRoot,
          send: () => {}
        });
        const loaded = await freshCompiler.loadExisting();
        assert.equal(loaded.ok, true, `fresh Compiler.loadExisting() failed: ${JSON.stringify(loaded)}`);
        assert.equal(path.resolve(loaded.pdf), path.resolve(res2.pdf), 'loadExisting() must locate ASCII fallback PDF');
      });
    }
  },

  // =========================================================================
  // F2.7 — Bibliography (build.bibliography, BibTeX/Biber Fixes, Multi-.aux, Rerun)
  // =========================================================================
  {
    id: 'F2.7-T1-01',
    feature: 'F2.7',
    features: ['F2.7'],
    name: 'build.bibliography = "auto" selects bibtex for \\bibliography and biber for biblatex',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nCite \\cite{k1}.\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const resA = await compiler.build();
        assert.equal(resA.ok, true, `Doc A (bibtex) failed: ${resA.transcriptTail}`);
        const traceA = toolchain.readTrace();
        assert.ok(findInvocations(traceA, 'bibtex').length >= 1, 'auto must select bibtex for \\bibliography{refs}');
        assert.equal(findInvocations(traceA, 'biber').length, 0, 'auto must not call biber for plain BibTeX doc');
        assert.ok(fs.existsSync(path.join(resA.cacheDirectory, 'main.bbl')), 'main.bbl must be written');
      });

      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{refs.bib}\n\\begin{document}\nCite \\cite{k1}.\n\\printbibliography\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const resB = await compiler.build();
        assert.equal(resB.ok, true, `Doc B (biber) failed: ${resB.transcriptTail}`);
        const traceB = toolchain.readTrace();
        assert.ok(findInvocations(traceB, 'biber').length >= 1, 'auto must select biber for biblatex .bcf');
        assert.equal(findInvocations(traceB, 'bibtex').length, 0, 'auto must not call bibtex for biblatex doc');
        assert.ok(fs.existsSync(path.join(resB.cacheDirectory, 'main.bbl')), 'main.bbl must be written by biber');
      });
    }
  },
  {
    id: 'F2.7-T1-02',
    feature: 'F2.7',
    features: ['F2.7'],
    name: 'Explicit build.bibliography = "bibtex8" runs bibtex8 and "none" skips bibliography completely',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nCite \\cite{k1}.\n\\bibliography{refs}\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'bibtex8' }
      }, async ({ toolchain, compiler, store }) => {
        const res1 = await compiler.build();
        assert.equal(res1.ok, true, `bibtex8 build failed: ${res1.transcriptTail}`);
        const trace1 = toolchain.readTrace();
        assert.ok(findInvocations(trace1, 'bibtex8').length >= 1, 'expected bibtex8 invocation');
        assert.equal(findInvocations(trace1, 'bibtex').length, 0, 'must not invoke plain bibtex when bibtex8 is configured');

        toolchain.clearTrace();
        store.set('build.bibliography', 'none');
        const res2 = await compiler.build();
        assert.equal(res2.ok, true, `bibliography=none build failed: ${res2.transcriptTail}`);
        const trace2 = toolchain.readTrace();
        assert.equal(findInvocations(trace2, /^(?:bibtex|bibtex8|biber)$/).length, 0, 'bibliography=none must skip all bib tools');
      });
    }
  },
  {
    id: 'F2.7-T1-03',
    feature: 'F2.7',
    features: ['F2.7'],
    name: 'BibTeX runs with cwd = rootDir, openout_any=a, resolves ../shared/refs, and preserves BIBINPUTS/BSTINPUTS',
    run: async () => {
      const toolchain = createFakeToolchain({
        preset: 'texlive-full',
        config: { requireBst: 'customstyle.bst' }
      });
      const ws = await createTestWorkspace({
        projectSubdir: 'paper',
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nSee \\cite{k1}.\n\\bibliographystyle{customstyle}\n\\bibliography{../shared/refs}\n\\end{document}\n'
        }
      });
      let env = null;
      try {
        // Place shared/refs.bib in sibling folder outside paper/ so relative ../shared/refs
        // ONLY resolves when bibtex cwd === paper/ (fails if cwd === paper/.latex_cache!).
        const sharedDir = path.join(ws.baseDir, 'shared');
        const extraBibDir = path.join(ws.baseDir, 'extra_bib');
        const extraBstDir = path.join(ws.baseDir, 'extra_bst');
        await fsp.mkdir(sharedDir, { recursive: true });
        await fsp.mkdir(extraBibDir, { recursive: true });
        await fsp.mkdir(extraBstDir, { recursive: true });
        await fsp.writeFile(path.join(sharedDir, 'refs.bib'), SAMPLE_BIB, 'utf8');
        await fsp.writeFile(path.join(extraBstDir, 'customstyle.bst'), '% custom bst\n', 'utf8');

        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain,
          settingsPatch: {
            'build.engine': 'xelatex',
            'build.bibliography': 'auto',
            'build.precompilePreamble': false,
            'tex.bibinputs': extraBibDir,
            'tex.bstinputs': extraBstDir
          }
        });
        env.tex.refreshEnv();

        const res = await env.compiler.build();
        assert.equal(res.ok, true, `expected ok=true with relative ../shared/refs & custom BSTINPUTS, got ${JSON.stringify({ ok: res.ok, failedStep: res.failedStep, tail: res.transcriptTail })}`);
        const bibCalls = findInvocations(toolchain.readTrace(), 'bibtex');
        assert.ok(bibCalls.length >= 1, 'expected bibtex invocation');
        assert.equal(path.resolve(bibCalls[0].cwd), path.resolve(ws.projectDir), `bibtex cwd must be rootDir (${ws.projectDir}), got ${bibCalls[0].cwd}`);
        assert.equal(bibCalls[0].env.openout_any, 'a', 'bibtex must receive openout_any=a');
        assert.ok(
          String(bibCalls[0].env.BIBINPUTS || '').includes(extraBibDir) &&
          String(bibCalls[0].env.BIBINPUTS || '').endsWith(path.delimiter),
          `bibtex BIBINPUTS must preserve custom dir and trailing delimiter; got ${JSON.stringify(bibCalls[0].env.BIBINPUTS)}`
        );
        assert.ok(
          String(bibCalls[0].env.BSTINPUTS || '').includes(extraBstDir) &&
          String(bibCalls[0].env.BSTINPUTS || '').endsWith(path.delimiter),
          `bibtex BSTINPUTS must preserve custom dir and trailing delimiter; got ${JSON.stringify(bibCalls[0].env.BSTINPUTS)}`
        );
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'main.bbl')), 'main.bbl must be created in cache');
      } finally {
        if (env) env.dispose();
        toolchain.dispose();
        await safeDisposeWorkspace(ws);
      }
    }
  },
  {
    id: 'F2.7-T1-04',
    feature: 'F2.7',
    features: ['F2.7'],
    name: 'Multi-.aux bibliography (multibib \\newcites) runs bibtex for both main.aux and sec.aux',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex':
            '\\documentclass{article}\n' +
            '\\usepackage{multibib}\n' +
            '\\newcites{sec}{Secondary}\n' +
            '\\begin{document}\n' +
            '\\cite{k1} and \\citesec{k1}.\n' +
            '\\bibliography{refs}\n' +
            '\\bibliographysec{secondary}\n' +
            '\\end{document}\n',
          'refs.bib': SAMPLE_BIB,
          'secondary.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `multibib build failed: ${res.transcriptTail}`);
        const bibCalls = findInvocations(toolchain.readTrace(), 'bibtex');
        assert.ok(bibCalls.length >= 2, `expected bibtex calls for both main and sec, got ${bibCalls.length}`);
        const targets = bibCalls.map((c) => path.basename(String(c.docArg || ''), '.aux'));
        assert.ok(targets.includes('main'), `expected bibtex target 'main'; got ${JSON.stringify(targets)}`);
        assert.ok(targets.includes('sec'), `expected bibtex target 'sec'; got ${JSON.stringify(targets)}`);
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'main.bbl')), 'main.bbl must exist');
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'sec.bbl')), 'sec.bbl must exist');
      });
    }
  },
  {
    id: 'F2.7-T1-05',
    feature: 'F2.7',
    features: ['F2.7'],
    name: 'Post-bibliography rerun passes run LaTeX -> BibTeX -> LaTeX -> LaTeX to resolve citations',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { rerunOnceAfterBib: true },
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nSee \\cite{k1}.\n\\bibliography{refs}\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'auto', 'build.maxRuns': 5 }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `post-bib rerun build failed: ${res.transcriptTail}`);
        const trace = toolchain.readTrace();
        const bibCalls = findInvocations(trace, 'bibtex');
        assert.ok(bibCalls.length >= 1, 'expected bibtex invocation');
        const bibSeq = bibCalls[0].seq;
        const postBibTex = findInvocations(trace, 'xelatex').filter((e) => e.seq > bibSeq);
        assert.ok(
          postBibTex.length >= 2,
          `expected >= 2 post-bib xelatex passes to converge citations/labels, got ${postBibTex.length}`
        );
        assertValidPdf(res.pdf, 'F2.7-T1-05 PDF');
      });
    }
  },

  // =========================================================================
  // F2.8 — .latexmkrc Without Perl & Respecting .latexmkrc ($out_dir, $pdf_mode)
  // =========================================================================
  {
    id: 'F2.8-T1-01',
    feature: 'F2.8',
    features: ['F2.8'],
    name: 'Project with .latexmkrc on MiKTeX without Perl falls back cleanly to direct engine',
    run: async () => {
      await withCompilerScenario({
        preset: 'miktex-no-perl',
        isolatePath: true,
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': '$biber = "biber %O %S";\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true without Perl on MiKTeX, got ${JSON.stringify({ ok: res.ok, failedStep: res.failedStep, tail: res.transcriptTail })}`);
        const trace = toolchain.readTrace();
        const xelatexCalls = findInvocations(trace, 'xelatex');
        assert.ok(xelatexCalls.length >= 1, 'expected direct xelatex fallback invocation');
        assertValidPdf(res.pdf, 'F2.8-T1-01 PDF');
      });
    }
  },
  {
    id: 'F2.8-T1-02',
    feature: 'F2.8',
    features: ['F2.8'],
    name: 'Runtime Perl-missing failure in latexmk automatically falls back honoring .latexmkrc $pdf_mode = 3',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { latexmkPerlMissing: true },
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': '$pdf_mode = 3;\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true after runtime Perl-missing fallback, got ${JSON.stringify({ ok: res.ok, failedStep: res.failedStep, tail: res.transcriptTail })}`);
        const trace = toolchain.readTrace();
        assert.ok(findInvocations(trace, 'latex').length >= 1, 'fallback for $pdf_mode=3 must run latex');
        assert.ok(findInvocations(trace, 'dvipdfmx').length >= 1, 'fallback for $pdf_mode=3 must run dvipdfmx');
        assertValidPdf(res.pdf, 'F2.8-T1-02 PDF');
      });
    }
  },
  {
    id: 'F2.8-T1-03',
    feature: 'F2.8',
    features: ['F2.8'],
    name: '.latexmkrc specifying $out_dir = "build" is respected and output PDF is discovered',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': '$out_dir = "build";\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto', 'build.pdfInRoot': true }
      }, async ({ toolchain, compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true with .latexmkrc $out_dir="build", got ${JSON.stringify({ ok: res.ok, tail: res.transcriptTail })}`);
        const mkCalls = findInvocations(toolchain.readTrace(), 'latexmk');
        assert.equal(mkCalls.length, 1, 'expected latexmk invocation');
        assert.ok(
          !mkCalls[0].argv.some((a) => /^--?out(?:put-)?dir(?:ectory)?=.*\.latex_cache/.test(a)),
          `latexmk must NOT clobber .latexmkrc $out_dir with .latex_cache; argv=${JSON.stringify(mkCalls[0].argv)}`
        );
        const expectedPdf = path.join(projectDir, 'build', 'main.pdf');
        assertValidPdf(expectedPdf, 'F2.8-T1-03 build/main.pdf');
        assertValidPdf(res.pdf, 'F2.8-T1-03 res.pdf');
        assertValidPdf(res.rootPdf || path.join(projectDir, 'main.pdf'), 'F2.8-T1-03 rootPdf');
      });
    }
  },
  {
    id: 'F2.8-T1-04',
    feature: 'F2.8',
    features: ['F2.8'],
    name: '.latexmkrc $pdf_mode = 5 (XeLaTeX) and $pdf_mode = 4 (LuaLaTeX) are honored on Perl-missing fallback',
    run: async () => {
      await withCompilerScenario({
        preset: 'miktex-no-perl',
        isolatePath: true,
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': '$pdf_mode = 5;\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res5 = await compiler.build();
        assert.equal(res5.ok, true, `$pdf_mode=5 fallback failed: ${res5.transcriptTail}`);
        const trace5 = toolchain.readTrace();
        assert.ok(findInvocations(trace5, 'xelatex').length >= 1, '$pdf_mode=5 fallback must invoke xelatex');
        assert.equal(findInvocations(trace5, 'pdflatex').length, 0, '$pdf_mode=5 fallback must NOT invoke pdflatex');
      });

      await withCompilerScenario({
        preset: 'miktex-no-perl',
        isolatePath: true,
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': '$pdf_mode = 4;\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res4 = await compiler.build();
        assert.equal(res4.ok, true, `$pdf_mode=4 fallback failed: ${res4.transcriptTail}`);
        const trace4 = toolchain.readTrace();
        assert.ok(findInvocations(trace4, 'lualatex').length >= 1, '$pdf_mode=4 fallback must invoke lualatex');
        assert.equal(findInvocations(trace4, 'pdflatex').length, 0, '$pdf_mode=4 fallback must NOT invoke pdflatex');
      });
    }
  },
  {
    id: 'F2.8-T1-05',
    feature: 'F2.8',
    features: ['F2.8'],
    name: 'Parent-directory .latexmkrc is passed via -r when root main.tex lives in a subdirectory',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          '.latexmkrc': '$biber = "biber %O %S";\n',
          'sub/main.tex': SIMPLE_DOC
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler, projectDir }) => {
        const subMain = path.join(projectDir, 'sub', 'main.tex');
        const res = await compiler.build({ file: subMain, forceFile: true });
        assert.equal(res.ok, true, `parent .latexmkrc build failed: ${res.transcriptTail}`);
        const mkCalls = findInvocations(toolchain.readTrace(), 'latexmk');
        assert.equal(mkCalls.length, 1, 'expected latexmk invocation');
        const rIdx = mkCalls[0].argv.indexOf('-r');
        assert.ok(rIdx >= 0 && rIdx + 1 < mkCalls[0].argv.length, `expected -r <parentRc> in argv: ${JSON.stringify(mkCalls[0].argv)}`);
        assert.equal(path.resolve(mkCalls[0].argv[rIdx + 1]), path.resolve(path.join(projectDir, '.latexmkrc')));
        assert.equal(path.resolve(mkCalls[0].cwd), path.resolve(path.join(projectDir, 'sub')));
        assertValidPdf(res.pdf, 'F2.8-T1-05 PDF');
      });
    }
  },

  // =========================================================================
  // F2.9 — makeindex / makeglossaries / nomencl & Uncapped maxRuns
  // =========================================================================
  {
    id: 'F2.9-T1-01',
    feature: 'F2.9',
    features: ['F2.9'],
    name: '\\makeindex invokes makeindex to generate .ind and reruns LaTeX',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{makeidx}\n\\makeindex\n\\begin{document}\nHello\\index{TeXora}.\n\\printindex\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `makeindex build failed: ${res.transcriptTail}`);
        const trace = toolchain.readTrace();
        const idxCalls = findInvocations(trace, 'makeindex');
        assert.ok(idxCalls.length >= 1, 'expected makeindex invocation');
        const postTex = findInvocations(trace, 'pdflatex').filter((e) => !e.argv.includes('-ini') && e.seq > idxCalls[0].seq);
        assert.ok(postTex.length >= 1, 'expected LaTeX rerun pass after makeindex');
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'main.ind')), 'main.ind must be generated in cache');
        assertValidPdf(res.pdf, 'F2.9-T1-01 PDF');
      });
    }
  },
  {
    id: 'F2.9-T1-02',
    feature: 'F2.9',
    features: ['F2.9'],
    name: 'nomencl (.nlo -> .nls) invokes makeindex with -s nomencl.ist and reruns LaTeX',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex':
            '\\documentclass{article}\n' +
            '\\usepackage{nomencl}\n' +
            '\\makenomenclature\n' +
            '\\begin{document}\n' +
            '\\nomenclature{$c$}{Speed of light}\n' +
            '\\printnomenclature\n' +
            '\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `nomencl build failed: ${res.transcriptTail}`);
        const trace = toolchain.readTrace();
        const nomenclCalls = findInvocations(trace, 'makeindex').filter((c) =>
          c.argv.some((a) => /nomencl\.ist/i.test(a))
        );
        assert.ok(nomenclCalls.length >= 1, `expected makeindex with nomencl.ist; trace=${JSON.stringify(trace.map((e) => ({ tool: e.tool, argv: e.argv })))}`);
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'main.nls')), 'main.nls must exist in cache');
        const postTex = findInvocations(trace, 'xelatex').filter((e) => e.seq > nomenclCalls[0].seq);
        assert.ok(postTex.length >= 1, 'expected xelatex rerun pass after nomencl makeindex');
        assertValidPdf(res.pdf, 'F2.9-T1-02 PDF');
      });
    }
  },
  {
    id: 'F2.9-T1-03',
    feature: 'F2.9',
    features: ['F2.9'],
    name: '\\makeglossaries invokes makeglossaries when Perl is available, creates .gls, and reruns LaTeX',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex':
            '\\documentclass{article}\n' +
            '\\usepackage{glossaries}\n' +
            '\\makeglossaries\n' +
            '\\begin{document}\n' +
            '\\printglossary\n' +
            '\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `makeglossaries build failed: ${res.transcriptTail}`);
        const trace = toolchain.readTrace();
        const glsCalls = findInvocations(trace, 'makeglossaries');
        assert.ok(glsCalls.length >= 1, 'expected makeglossaries invocation');
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'main.gls')), 'main.gls must exist in cache');
        const postTex = findInvocations(trace, 'xelatex').filter((e) => e.seq > glsCalls[0].seq);
        assert.ok(postTex.length >= 1, 'expected xelatex rerun pass after makeglossaries');
        assertValidPdf(res.pdf, 'F2.9-T1-03 PDF');
      });
    }
  },
  {
    id: 'F2.9-T1-04',
    feature: 'F2.9',
    features: ['F2.9'],
    name: 'Glossary fallback chain: makeglossaries (absent) -> makeglossaries-lite -> makeindex via \\@newglossary',
    run: async () => {
      const glsDoc =
        '\\documentclass{article}\n' +
        '\\usepackage{glossaries}\n' +
        '\\makeglossaries\n' +
        '\\begin{document}\n' +
        '\\printglossary\n' +
        '\\end{document}\n';

      // Subcase A: makeglossaries & perl absent -> falls back to makeglossaries-lite
      await withCompilerScenario({
        preset: 'texlive-no-makeglossaries',
        isolatePath: true,
        files: { 'main.tex': glsDoc },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ toolchain, compiler }) => {
        const resA = await compiler.build();
        assert.equal(resA.ok, true, `makeglossaries-lite fallback failed: ${resA.transcriptTail}`);
        const liteCalls = findInvocations(toolchain.readTrace(), 'makeglossaries-lite');
        assert.ok(liteCalls.length >= 1, 'expected fallback to makeglossaries-lite');
        assert.ok(fs.existsSync(path.join(resA.cacheDirectory, 'main.gls')), 'main.gls must be produced by makeglossaries-lite');
      });

      // Subcase B: both makeglossaries and makeglossaries-lite absent -> falls back to makeindex via \@newglossary
      await withCompilerScenario({
        preset: 'texlive-no-makeglossaries',
        toolchainOpts: { exclude: ['makeglossaries-lite'] },
        isolatePath: true,
        files: { 'main.tex': glsDoc },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ toolchain, compiler }) => {
        const resB = await compiler.build();
        assert.equal(resB.ok, true, `makeindex glossary fallback failed: ${resB.transcriptTail}`);
        const idxCalls = findInvocations(toolchain.readTrace(), 'makeindex');
        assert.ok(idxCalls.length >= 1, 'expected fallback to makeindex via \\@newglossary');
        assert.ok(fs.existsSync(path.join(resB.cacheDirectory, 'main.gls')), 'main.gls must be produced by makeindex fallback');
      });
    }
  },
  {
    id: 'F2.9-T1-05',
    feature: 'F2.9',
    features: ['F2.9'],
    name: 'Uncapped maxRuns (>3) converges on 5-pass document and early-exits before pass 6',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { convergeAfterPass: 5 },
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\n\\tableofcontents\nSee \\ref{sec:a}.\n\\section{A}\\label{sec:a}\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.maxRuns': 6 }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `5-pass convergence build failed: ${res.transcriptTail}`);
        const passes = findInvocations(toolchain.readTrace(), 'xelatex');
        assert.equal(
          passes.length,
          5,
          `expected exactly 5 passes (uncapped above 3, early-exit before 6), got ${passes.length}`
        );
        assertValidPdf(res.pdf, 'F2.9-T1-05 PDF');
      });
    }
  },

  // =========================================================================
  // F2.10 — Build Success Judgment, partialOk, & parseLatexLog Fixes
  // =========================================================================
  {
    id: 'F2.10-T1-01',
    feature: 'F2.10',
    features: ['F2.10'],
    name: 'Pass 1 fails (exit 1) but Pass 2 recovers (exit 0 + valid fresh PDF) -> ok: true',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { failPass1RecoverPass2: true },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex', 'build.maxRuns': 3 }
      }, async ({ toolchain, compiler, projectDir }) => {
        const res = await compiler.build();
        const passes = findInvocations(toolchain.readTrace(), 'xelatex');
        assert.ok(passes.length >= 2, `expected >= 2 passes for recovery, got ${passes.length}`);
        assert.equal(passes[0].exitCode, 1, 'precondition: pass 1 must exit 1');
        assert.equal(passes[passes.length - 1].exitCode, 0, 'precondition: final pass must exit 0');
        assert.equal(res.ok, true, `recovered build must return ok=true, got ${JSON.stringify({ ok: res.ok, code: res.code, failedStep: res.failedStep })}`);
        assertValidPdf(res.pdf, 'F2.10-T1-01 PDF');
        assertValidPdf(res.rootPdf || path.join(projectDir, 'main.pdf'), 'F2.10-T1-01 root PDF');
      });
    }
  },
  {
    id: 'F2.10-T1-02',
    feature: 'F2.10',
    features: ['F2.10'],
    name: 'Non-fatal nonstopmode error with fresh valid PDF returns partialOk: true, pdf/previewPdf, and error problems',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: {
          nonFatalErrorWithPdf: true,
          nonFatalErrorText: './main.tex:12: Missing $ inserted.'
        },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex', 'build.maxRuns': 2 }
      }, async ({ compiler }) => {
        const res = await compiler.build();
        assert.equal(res.partialOk, true, `expected partialOk=true when fresh valid PDF produced despite non-fatal error; got ${JSON.stringify({ ok: res.ok, partialOk: res.partialOk, pdf: res.pdf, errorCount: res.errorCount })}`);
        assertValidPdf(res.pdf, 'F2.10-T1-02 partialOk PDF');
        assertValidPdf(res.previewPdf, 'F2.10-T1-02 partialOk previewPdf');
        assert.ok(res.errorCount >= 1, `expected errorCount >= 1, got ${res.errorCount}`);
        assert.ok(
          Array.isArray(res.problems) && res.problems.some((p) => p.severity === 'error' && p.line === 12),
          `expected error problem at line 12, got ${JSON.stringify(res.problems)}`
        );
      });
    }
  },
  {
    id: 'F2.10-T1-03',
    feature: 'F2.10',
    features: ['F2.10'],
    name: 'parseLatexLog classifies -file-line-error warnings and info accurately with zero false errors',
    run: async () => {
      const log = [
        './main.tex:14: LaTeX Warning: Reference `fig:1\' on page 1 undefined.',
        './main.tex:20: Package hyperref Warning: Token not allowed in a PDF string.',
        './main.tex:25: Overfull \\hbox (12.3pt too wide) in paragraph at lines 25--28',
        './main.tex:30: Package rerunfilecheck Info: File `main.out\' has changed.'
      ].join('\n');
      const problems = parseLatexLog(log, { rootFile: 'main.tex' });
      const errors = problems.filter((p) => p.severity === 'error');
      assert.equal(errors.length, 0, `expected 0 false errors, got ${JSON.stringify(errors)}`);
      assert.ok(
        problems.some((p) => p.severity === 'warning' && p.line === 14),
        `expected warning at line 14, got ${JSON.stringify(problems)}`
      );
      assert.ok(
        problems.some((p) => p.severity === 'warning' && p.line === 20),
        `expected warning at line 20, got ${JSON.stringify(problems)}`
      );
      assert.ok(
        problems.some((p) => p.severity === 'warning' && p.line === 25),
        `expected Overfull warning at line 25, got ${JSON.stringify(problems)}`
      );
      assert.ok(
        problems.some((p) => p.severity === 'info' && p.line === 30),
        `expected info at line 30, got ${JSON.stringify(problems)}`
      );
    }
  },
  {
    id: 'F2.10-T1-04',
    feature: 'F2.10',
    features: ['F2.10'],
    name: 'parseLatexLog extracts missingFile under both standard ! LaTeX Error and -file-line-error formats',
    run: async () => {
      const log = [
        '! LaTeX Error: File `enumitem.sty\' not found.',
        'l.2 \\usepackage{enumitem}',
        './main.tex:3: LaTeX Error: File `myclass.cls\' not found.',
        'C:/proj/main.tex:5: LaTeX Error: File `t1enc.def\' not found.'
      ].join('\n');
      const problems = parseLatexLog(log, { rootFile: 'main.tex' });
      const pSty = problems.find((p) => p.missingFile === 'enumitem.sty');
      const pCls = problems.find((p) => p.missingFile === 'myclass.cls');
      const pDef = problems.find((p) => p.missingFile === 't1enc.def');
      assert.ok(pSty, `expected missingFile=enumitem.sty in ${JSON.stringify(problems)}`);
      assert.ok(pCls && pCls.line === 3, `expected missingFile=myclass.cls at line 3 in ${JSON.stringify(problems)}`);
      assert.ok(pDef && pDef.line === 5, `expected missingFile=t1enc.def at line 5 in ${JSON.stringify(problems)}`);
    }
  },
  {
    id: 'F2.10-T1-05',
    feature: 'F2.10',
    features: ['F2.10'],
    name: 'parseLatexLog captures Overfull line number (not pt width) and classifies ! Run number as info',
    run: async () => {
      const log = [
        '! Run number 1 of rule \'pdflatex\'',
        'Overfull \\hbox (14.5pt too wide) in paragraph at lines 42--45'
      ].join('\n');
      const problems = parseLatexLog(log, { rootFile: 'main.tex' });
      const badbox = problems.find((p) => p.kind === 'badbox');
      assert.ok(badbox, `expected badbox entry in ${JSON.stringify(problems)}`);
      assert.equal(badbox.line, 42, `expected badbox line=42 (not 14.5pt), got ${badbox.line}`);
      assert.equal(badbox.severity, 'warning');

      const runNum = problems.find((p) => /run number|再次编译/i.test(p.message) || p.severity === 'info');
      assert.ok(runNum, `expected info entry for ! Run number in ${JSON.stringify(problems)}`);
      assert.equal(runNum.severity, 'info', `! Run number must be info, not error; got ${JSON.stringify(problems)}`);
      assert.equal(problems.filter((p) => p.severity === 'error').length, 0, `! Run number must not produce error; got ${JSON.stringify(problems)}`);
    }
  },

  // =========================================================================
  // F2.15 — extraArgs Ordering & Console Log Lock Contention
  // =========================================================================
  {
    id: 'F2.15-T1-01',
    feature: 'F2.15',
    features: ['F2.15'],
    name: 'build.extraArgs flags are placed BEFORE docArg in direct engine invocation',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.extraArgs': '-draftmode --max-print-line=1000'
        }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `build failed: ${res.transcriptTail}`);
        const calls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls.length >= 1);
        assertArgBeforeDoc(calls[0], '-draftmode', 'F2.15-T1-01 draftmode');
        assertArgBeforeDoc(calls[0], '--max-print-line=1000', 'F2.15-T1-01 max-print-line');
      });
    }
  },
  {
    id: 'F2.15-T1-02',
    feature: 'F2.15',
    features: ['F2.15'],
    name: 'build.extraArgs flags are placed BEFORE docArg in latexmk invocation',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: {
          'build.engine': 'latexmk',
          'build.extraArgs': '-f -silent'
        }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `latexmk extraArgs build failed: ${res.transcriptTail}`);
        const calls = findInvocations(toolchain.readTrace(), 'latexmk');
        assert.equal(calls.length, 1);
        assertArgBeforeDoc(calls[0], '-f', 'F2.15-T1-02 -f');
        assertArgBeforeDoc(calls[0], '-silent', 'F2.15-T1-02 -silent');
      });
    }
  },
  {
    id: 'F2.15-T1-03',
    feature: 'F2.15',
    features: ['F2.15'],
    name: 'Duplicate flags across base args, shellEscape, and extraArgs are deduplicated before docArg',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.shellEscape': 'always',
          'build.extraArgs': '-synctex=1 -interaction=nonstopmode -shell-escape'
        }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `dedup build failed: ${res.transcriptTail}`);
        const calls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls.length >= 1);
        const argv = calls[0].argv;
        assert.equal(argv.filter((a) => a === '-synctex=1').length, 1, `duplicate -synctex=1 in ${JSON.stringify(argv)}`);
        assert.equal(argv.filter((a) => a === '-interaction=nonstopmode').length, 1, `duplicate -interaction=nonstopmode in ${JSON.stringify(argv)}`);
        assert.equal(argv.filter((a) => a === '-shell-escape').length, 1, `duplicate -shell-escape in ${JSON.stringify(argv)}`);
        assertArgBeforeDoc(calls[0], '-shell-escape', 'F2.15-T1-03');
      });
    }
  },
  {
    id: 'F2.15-T1-04',
    feature: 'F2.15',
    features: ['F2.15'],
    name: 'Multi-step build uses per-step temp console logs cleaned in finally (no compile-console.log leftover)',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nCite \\cite{k1}.\n\\bibliography{refs}\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.bibliography': 'auto' }
      }, async ({ compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `multi-step build failed: ${res.transcriptTail}`);
        assertNoTempConsoleLogs(res.cacheDirectory, 'F2.15-T1-04');
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'main.log')), 'real main.log must be preserved');
      });
    }
  },
  {
    id: 'F2.15-T1-05',
    feature: 'F2.15',
    features: ['F2.15'],
    name: 'Concurrent run.js invocations alongside Compiler.build() execute cleanly without log-file collision',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ compiler, tex, projectDir }) => {
        const pdflatexExe = tex.get('pdflatex');
        const kpseExe = tex.get('kpsewhich');
        const [buildRes, ver1, ver2, kpseRes] = await Promise.all([
          compiler.build(),
          run(pdflatexExe, ['--version'], { cwd: projectDir, env: tex.env, timeout: 10000 }),
          run(pdflatexExe, ['--version'], { cwd: projectDir, env: tex.env, timeout: 10000 }),
          run(kpseExe, ['-var-value=TEXMFHOME'], { cwd: projectDir, env: tex.env, timeout: 10000 })
        ]);
        assert.equal(buildRes.ok, true, `concurrent build failed: ${buildRes.transcriptTail}`);
        assert.equal(ver1.code, 0);
        assert.equal(ver2.code, 0);
        assert.equal(kpseRes.code, 0);
        assert.ok(ver1.output.includes('pdflatex'), `ver1 output corrupted: ${ver1.output}`);
        assert.ok(ver2.output.includes('pdflatex'), `ver2 output corrupted: ${ver2.output}`);
        assert.notEqual(ver1.file, ver2.file, 'concurrent run() calls must use distinct output files');
        assert.ok(kpseRes.output.trim().length > 0, 'kpsewhich output must not be truncated');
      });
    }
  },

  // =========================================================================
  // F2.16 — Preamble .fmt Precompilation Hardening
  // =========================================================================
  {
    id: 'F2.16-T1-01',
    feature: 'F2.16',
    features: ['F2.16'],
    name: 'Cold pdflatex build warms .fmt in background; second build loads -fmt= with TEXFORMATS',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        precompile: true,
        settleBgMs: 150,
        files: { 'main.tex': PREAMBLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ toolchain, compiler }) => {
        const res1 = await compiler.build();
        assert.equal(res1.ok, true, `cold build failed: ${res1.transcriptTail}`);
        const cache = res1.cacheDirectory;
        await waitForCondition(
          () => listFmtFiles(cache).length > 0 && findInvocations(toolchain.readTrace(), 'pdflatex').some((e) => e.argv.includes('-ini')),
          { timeoutMs: 5000, label: 'background .fmt warming' }
        );

        toolchain.clearTrace();
        const res2 = await compiler.build();
        assert.equal(res2.ok, true, `warm build failed: ${res2.transcriptTail}`);
        const build2Calls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(build2Calls.length >= 1, 'expected pdflatex invocation on build 2');
        const fmtArg = build2Calls[0].argv.find((a) => a.startsWith('-fmt=texora-fmt-pdflatex-'));
        assert.ok(fmtArg, `expected -fmt=texora-fmt-pdflatex-... on build 2; argv=${JSON.stringify(build2Calls[0].argv)}`);
        assert.ok(
          String(build2Calls[0].env.TEXFORMATS || '').includes(cache),
          `expected TEXFORMATS to include cache dir ${cache}; got ${JSON.stringify(build2Calls[0].env.TEXFORMATS)}`
        );
        assertValidPdf(res2.pdf, 'F2.16-T1-01 warm PDF');
      });
    }
  },
  {
    id: 'F2.16-T1-02',
    feature: 'F2.16',
    features: ['F2.16'],
    name: 'Editing local .cls dependency invalidates .fmt fingerprint hash and does not reuse stale .fmt',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        precompile: true,
        settleBgMs: 200,
        files: {
          'mycustom.cls': '\\ProvidesClass{mycustom}\n\\LoadClass{article}\n\\newcommand{\\ver}{v1}\n',
          'main.tex': '\\documentclass{mycustom}\n\\usepackage{amsmath}\n\\begin{document}\n\\ver\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ toolchain, compiler, projectDir }) => {
        const res1 = await compiler.build();
        assert.equal(res1.ok, true, `build 1 failed: ${res1.transcriptTail}`);
        const cache = res1.cacheDirectory;
        await waitForCondition(() => listFmtFiles(cache).length > 0, { timeoutMs: 5000, label: 'initial .fmt for mycustom.cls' });
        const fmt1 = listFmtFiles(cache)[0];
        const fmt1Name = path.basename(fmt1, '.fmt');

        // Modify local .cls and advance mtime
        const clsPath = path.join(projectDir, 'mycustom.cls');
        await fsp.writeFile(clsPath, '\\ProvidesClass{mycustom}\n\\LoadClass{article}\n\\newcommand{\\ver}{v2-updated}\n', 'utf8');
        const future = new Date(Date.now() + 3000);
        await fsp.utimes(clsPath, future, future);

        toolchain.clearTrace();
        const res2 = await compiler.build();
        assert.equal(res2.ok, true, `build 2 failed: ${res2.transcriptTail}`);
        const calls2 = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls2.length >= 1);
        assert.ok(
          !calls2.some((c) => c.argv.includes(`-fmt=${fmt1Name}`)),
          `build 2 MUST NOT load stale ${fmt1Name} after local mycustom.cls changed; argv=${JSON.stringify(calls2[0].argv)}`
        );
        await waitForCondition(
          () => listFmtFiles(cache).some((f) => f !== fmt1),
          { timeoutMs: 5000, label: 'new .fmt after mycustom.cls edit' }
        );
      });
    }
  },
  {
    id: 'F2.16-T1-03',
    feature: 'F2.16',
    features: ['F2.16'],
    name: 'Editing local .sty and transitive \\RequirePackage / \\input dependencies invalidates .fmt hash',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        precompile: true,
        settleBgMs: 200,
        files: {
          'mymacros.sty': '\\ProvidesPackage{mymacros}\n\\RequirePackage{submacro}\n\\input{defs.tex}\n',
          'submacro.sty': '\\ProvidesPackage{submacro}\n\\newcommand{\\subv}{1}\n',
          'defs.tex': '\\newcommand{\\defv}{1}\n',
          'main.tex': '\\documentclass{article}\n\\usepackage{mymacros}\n\\begin{document}\n\\subv \\defv\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ toolchain, compiler, projectDir }) => {
        const res1 = await compiler.build();
        assert.equal(res1.ok, true, `build 1 failed: ${res1.transcriptTail}`);
        const cache = res1.cacheDirectory;
        await waitForCondition(() => listFmtFiles(cache).length > 0, { timeoutMs: 5000, label: 'initial .fmt for local .sty chain' });
        const fmt1 = listFmtFiles(cache)[0];
        const fmt1Name = path.basename(fmt1, '.fmt');

        // Edit transitive submacro.sty
        const subPath = path.join(projectDir, 'submacro.sty');
        await fsp.writeFile(subPath, '\\ProvidesPackage{submacro}\n\\newcommand{\\subv}{2-changed}\n', 'utf8');
        const t1 = new Date(Date.now() + 3000);
        await fsp.utimes(subPath, t1, t1);

        toolchain.clearTrace();
        const res2 = await compiler.build();
        assert.equal(res2.ok, true, `build 2 failed: ${res2.transcriptTail}`);
        const calls2 = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(
          !calls2.some((c) => c.argv.includes(`-fmt=${fmt1Name}`)),
          `build 2 must invalidate ${fmt1Name} when transitive submacro.sty changes`
        );
        await waitForCondition(
          () => listFmtFiles(cache).some((f) => f !== fmt1),
          { timeoutMs: 5000, label: 'second .fmt after submacro.sty edit' }
        );
        const fmt2 = listFmtFiles(cache).find((f) => f !== fmt1);
        const fmt2Name = path.basename(fmt2, '.fmt');

        // Edit transitive defs.tex
        const defsPath = path.join(projectDir, 'defs.tex');
        await fsp.writeFile(defsPath, '\\newcommand{\\defv}{2-changed}\n', 'utf8');
        const t2 = new Date(Date.now() + 6000);
        await fsp.utimes(defsPath, t2, t2);

        toolchain.clearTrace();
        const res3 = await compiler.build();
        assert.equal(res3.ok, true, `build 3 failed: ${res3.transcriptTail}`);
        const calls3 = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(
          !calls3.some((c) => c.argv.includes(`-fmt=${fmt2Name}`)),
          `build 3 must invalidate ${fmt2Name} when transitive defs.tex changes`
        );
      });
    }
  },
  {
    id: 'F2.16-T1-04',
    feature: 'F2.16',
    features: ['F2.16'],
    name: 'Background -ini writes to a temp jobname and atomically replaces final .fmt without leaving temp files',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        precompile: true,
        config: { iniDelayMs: 200 },
        settleBgMs: 250,
        files: { 'main.tex': PREAMBLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `build failed: ${res.transcriptTail}`);
        const cache = res.cacheDirectory;
        await waitForCondition(
          () => listFmtFiles(cache).length > 0 && findInvocations(toolchain.readTrace(), 'pdflatex').some((e) => e.argv.includes('-ini')),
          { timeoutMs: 5000, label: 'atomic -ini completion' }
        );
        // Allow rename/cleanup to settle
        await sleep(80);
        const finalFmts = listFmtFiles(cache);
        assert.equal(finalFmts.length, 1, `expected exactly 1 final .fmt, got ${JSON.stringify(finalFmts)}`);
        const finalBase = path.basename(finalFmts[0], '.fmt');

        const iniCall = findInvocations(toolchain.readTrace(), 'pdflatex').find((e) => e.argv.includes('-ini'));
        assert.ok(iniCall, 'expected -ini invocation');
        const jobArg = iniCall.argv.find((a) => a.startsWith('-jobname='));
        assert.ok(jobArg, `expected -jobname= in -ini argv: ${JSON.stringify(iniCall.argv)}`);
        const iniJobName = jobArg.slice('-jobname='.length);
        assert.notEqual(
          iniJobName,
          finalBase,
          `-ini must compile to a temporary jobname before atomic replacement, not directly to final "${finalBase}"`
        );
        const leftoverTmp = fs.readdirSync(cache).filter((f) => f.includes(iniJobName) && f.endsWith('.fmt'));
        assert.deepEqual(leftoverTmp, [], `temp .fmt file should be moved/removed after atomic replace: ${JSON.stringify(leftoverTmp)}`);
      });
    }
  },
  {
    id: 'F2.16-T1-05',
    feature: 'F2.16',
    features: ['F2.16'],
    name: 'Incompatible .fmt triggers automatic discard, clean fallback without -fmt=, and blacklists hash on build 3',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        precompile: true,
        settleBgMs: 200,
        files: { 'main.tex': PREAMBLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ toolchain, compiler }) => {
        const res1 = await compiler.build();
        assert.equal(res1.ok, true, `build 1 failed: ${res1.transcriptTail}`);
        const cache = res1.cacheDirectory;
        await waitForCondition(() => listFmtFiles(cache).length > 0, { timeoutMs: 5000, label: 'initial .fmt warming' });
        const fmtPath = path.join(cache, listFmtFiles(cache)[0]);

        toolchain.updateConfig({ incompatibleFmt: true });
        toolchain.clearTrace();

        const res2 = await compiler.build();
        assert.equal(res2.ok, true, `build 2 should recover cleanly from incompatible .fmt: ${res2.transcriptTail}`);
        const calls2 = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls2.some((c) => c.argv.some((a) => a.startsWith('-fmt=')) && c.exitCode !== 0), 'expected failed -fmt= attempt');
        assert.ok(calls2.some((c) => !c.argv.some((a) => a.startsWith('-fmt=')) && c.exitCode === 0), 'expected clean fallback without -fmt=');
        assert.equal(fs.existsSync(fmtPath), false, 'bad .fmt file must be deleted on incompatibility');

        toolchain.clearTrace();
        const res3 = await compiler.build();
        assert.equal(res3.ok, true, `build 3 failed: ${res3.transcriptTail}`);
        await sleep(150);
        const trace3 = toolchain.readTrace();
        assert.equal(
          findInvocations(trace3, 'pdflatex').filter((c) => c.argv.some((a) => a.startsWith('-fmt=')) || c.argv.includes('-ini')).length,
          0,
          'build 3 must NOT retry blacklisted hash with -fmt= or -ini'
        );
      });
    }
  }
];

module.exports = {
  tier: 1,
  suite: 'part2-compiler',
  tests
};
