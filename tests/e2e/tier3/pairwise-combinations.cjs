'use strict';
/**
 * TeXora E2E Tier 3 — Cross-Feature Pairwise Combination Tests (T3-01 .. T3-24)
 *
 * Covers non-trivial pairwise interactions across all 21 features (F1.1–F1.5 and F2.1–F2.16)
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
  loadModule,
  runEngineDetect
} = require('../harness/workspace');
const {
  assertValidPdf,
  findInvocations,
  assertArgBeforeDoc,
  assertNoTempConsoleLogs,
  waitForCondition
} = require('../harness/assertions');

const SAMPLE_BIB = `@article{k1,
  author = {Donald Knuth},
  title = {The TeXbook},
  journal = {Computers \\& Typesetting},
  year = {1984}
}
`;

/**
 * Recursively collect all files matching a predicate under `dir`.
 */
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

/**
 * Helper: wait briefly for a `.fmt` file to appear under `dir`.
 */
async function waitForFmtFile(dir, timeoutMs = 6000) {
  return waitForCondition(
    () => {
      if (!fs.existsSync(dir)) return null;
      const hit = fs.readdirSync(dir).find((f) => /^texora-fmt-[a-z]+-[0-9a-f]+\.fmt$/i.test(f));
      return hit ? path.join(dir, hit) : null;
    },
    { timeoutMs, intervalMs: 60, label: `precompiled .fmt in ${dir}` }
  );
}

const tests = [
  // =========================================================================
  // T3-01: F2.2 x F2.3
  // =========================================================================
  {
    id: 'T3-01',
    feature: 'F2.2',
    features: ['F2.2', 'F2.3'],
    name: 'Magic % !TeX program = latex+dvips+ps2pdf overrides default xelatex and runs DVI->PS->PDF toolchain',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '% !TeX program = latex+dvips+ps2pdf',
            '\\documentclass{article}',
            '\\usepackage{pstricks}',
            '\\begin{document}',
            'PSTricks pairwise test.',
            '\\end{document}'
          ].join('\n') + '\n'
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
          settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto' }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-01 output PDF');
        assert.ok(findInvocations(trace, 'latex').length >= 1, 'Expected latex invocation from magic comment');
        assert.ok(findInvocations(trace, 'dvips').length >= 1, 'Expected dvips invocation');
        assert.ok(
          findInvocations(trace, /^(ps2pdf|gs)$/).length >= 1,
          'Expected ps2pdf or gs invocation'
        );
        assert.equal(findInvocations(trace, 'xelatex').length, 0, 'Default xelatex must NOT be invoked');
        assert.equal(
          res.effectiveEngine,
          'latex-dvips',
          `Expected effectiveEngine === 'latex-dvips', got ${JSON.stringify(res.effectiveEngine)}`
        );
        assert.ok(res.magicSource, 'Expected magicSource metadata in build result');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-02: F2.2 x F2.7
  // =========================================================================
  {
    id: 'T3-02',
    feature: 'F2.2',
    features: ['F2.2', 'F2.7'],
    name: 'Magic % !BIB program = bibtex8 overrides build.bibliography = biber',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '% !BIB program = bibtex8',
            '\\documentclass{article}',
            '\\begin{document}',
            'See \\cite{k1}.',
            '\\bibliographystyle{plain}',
            '\\bibliography{refs}',
            '\\end{document}'
          ].join('\n') + '\n',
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
          settingsPatch: { 'build.engine': 'pdflatex', 'build.bibliography': 'biber' }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-02 output PDF');
        assert.ok(findInvocations(trace, 'bibtex8').length >= 1, 'Expected bibtex8 to run per magic comment');
        assert.equal(findInvocations(trace, 'biber').length, 0, 'biber must NOT run when % !BIB program = bibtex8');
        assert.equal(
          res.effectiveBib,
          'bibtex8',
          `Expected effectiveBib === 'bibtex8', got ${JSON.stringify(res.effectiveBib)}`
        );
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-03: F2.2 x F2.12
  // =========================================================================
  {
    id: 'T3-03',
    feature: 'F2.2',
    features: ['F2.2', 'F2.12'],
    name: 'Chained % !TeX root from deep chapter resolves thesis.tex over decoy main.tex under compileTarget = auto',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{article}',
            '\\begin{document}',
            'Decoy standalone document.',
            '\\end{document}'
          ].join('\n') + '\n',
          'thesis.tex': [
            '\\documentclass{book}',
            '\\begin{document}',
            '\\input{chapters/ch1}',
            '\\end{document}'
          ].join('\n') + '\n',
          'chapters/ch1.tex': [
            '% !TeX root = ../thesis.tex',
            '\\chapter{Intro}',
            '\\input{sec1}'
          ].join('\n') + '\n',
          'chapters/sec1.tex': [
            '% !TeX root = ch1.tex',
            '\\section{Background}',
            'Text here.'
          ].join('\n') + '\n'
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
          settingsPatch: { 'build.engine': 'pdflatex', 'build.compileTarget': 'auto', 'build.pdfInRoot': true }
        });
        const mainPath = path.join(ws.projectDir, 'main.tex');
        const sec1Path = path.join(ws.projectDir, 'chapters', 'sec1.tex');
        const thesisPath = path.join(ws.projectDir, 'thesis.tex');

        // Precondition: project.rootFile must point to decoy main.tex so ONLY chained
        // % !TeX root resolution from sec1.tex -> ch1.tex -> thesis.tex can satisfy this test.
        assert.equal(
          path.resolve(env.project.rootFile),
          path.resolve(mainPath),
          `Precondition failed: expected project.rootFile to be decoy main.tex, got ${env.project.rootFile}`
        );

        const res = await env.compiler.build({ file: sec1Path });
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected build ok, got: ${JSON.stringify(res)}`);
        assert.equal(
          path.resolve(res.rootFile),
          path.resolve(thesisPath),
          `Expected rootFile to resolve to thesis.tex, got ${res.rootFile}`
        );
        assertValidPdf(res.pdf, 'T3-03 thesis PDF');
        assertValidPdf(path.join(ws.projectDir, 'thesis.pdf'), 'T3-03 root thesis.pdf');
        const pdfCalls = findInvocations(trace, 'pdflatex');
        assert.ok(pdfCalls.length >= 1, 'Expected pdflatex invocations');
        assert.ok(
          pdfCalls.every((c) => path.basename(c.docArg) === 'thesis.tex'),
          `Expected pdflatex to compile thesis.tex, got docArgs: ${pdfCalls.map((c) => c.docArg).join(', ')}`
        );
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-04: F2.2 x F2.5
  // =========================================================================
  {
    id: 'T3-04',
    feature: 'F2.2',
    features: ['F2.2', 'F2.5'],
    name: 'Malicious % !TeX program = pdflatex -shell-escape is rejected and untrusted minted surfaces needsShellEscape',
    run: async () => {
      const { parseMagicComments } = loadModule('electron/lib/magic-comments.js');
      const source = [
        '% !TeX program = pdflatex -shell-escape',
        '\\documentclass{article}',
        '\\usepackage{minted}',
        '\\begin{document}',
        '\\begin{minted}{python}',
        'print("hi")',
        '\\end{minted}',
        '\\end{document}'
      ].join('\n') + '\n';

      const parsed = parseMagicComments(source);
      assert.ok(!parsed.program, `Malicious program string must be rejected, got: ${JSON.stringify(parsed.program)}`);

      const ws = await createTestWorkspace({ files: { 'main.tex': source } });
      const tc = createFakeToolchain({ preset: 'texlive-full' });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: { 'build.engine': 'pdflatex', 'build.shellEscape': 'ask' }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, false, 'Untrusted minted build with malicious magic comment must NOT succeed');
        assert.equal(res.needsShellEscape, true, 'Expected needsShellEscape === true');
        for (const call of findInvocations(trace, 'pdflatex')) {
          assert.ok(
            !call.argv.includes('-shell-escape') && !call.argv.includes('--shell-escape'),
            `Must NEVER pass -shell-escape for untrusted project: ${JSON.stringify(call.argv)}`
          );
        }
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-05: F2.3 x F2.8
  // =========================================================================
  {
    id: 'T3-05',
    feature: 'F2.3',
    features: ['F2.3', 'F2.8'],
    name: '.latexmkrc $pdf_mode = 2 (PS->PDF) on MiKTeX without Perl falls back cleanly to latex -> dvips -> ps2pdf',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          '.latexmkrc': '$pdf_mode = 2;\n',
          'main.tex': [
            '\\documentclass{article}',
            '\\begin{document}',
            'PS mode without Perl.',
            '\\end{document}'
          ].join('\n') + '\n'
        }
      });
      const tc = createFakeToolchain({
        preset: 'miktex-no-perl',
        config: { latexmkPerlMissing: true }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          isolatePath: true,
          settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto' }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected fallback build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-05 fallback PS->PDF output');
        assert.ok(findInvocations(trace, 'latex').length >= 1, 'Expected direct latex invocation for $pdf_mode = 2');
        assert.ok(findInvocations(trace, 'dvips').length >= 1, 'Expected dvips invocation for $pdf_mode = 2');
        assert.ok(
          findInvocations(trace, /^(ps2pdf|gs)$/).length >= 1,
          'Expected ps2pdf or gs invocation for $pdf_mode = 2'
        );
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-06: F2.4 x F2.6
  // =========================================================================
  {
    id: 'T3-06',
    feature: 'F2.4',
    features: ['F2.4', 'F2.6'],
    name: '\\include{chapters/ch1} inside non-ASCII path mirrors chapters/ into ASCII fallback cache',
    run: async () => {
      const ws = await createTestWorkspace({
        projectSubdir: '论文_第1章',
        files: {
          'main.tex': [
            '\\documentclass{book}',
            '\\begin{document}',
            '\\include{chapters/ch1}',
            '\\end{document}'
          ].join('\n') + '\n',
          'chapters/ch1.tex': '\\chapter{绪论}\n内容测试。\n'
        }
      });
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { nonAsciiErrorMode: 'putenv' }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: { 'build.engine': 'xelatex' }
        });
        const res = await env.compiler.build();
        assert.equal(res.ok, true, `Expected fallback build ok, got: ${JSON.stringify(res)}`);
        assert.equal(res.cacheFallback, true, 'Expected cacheFallback === true');
        assert.ok(!/[^\x20-\x7e]/.test(res.cacheDirectory), `Fallback cache must be ASCII: ${res.cacheDirectory}`);
        assert.ok(
          fs.existsSync(path.join(res.cacheDirectory, 'chapters', 'ch1.aux')),
          'Expected chapters/ch1.aux mirrored inside ASCII fallback cache'
        );
        assertValidPdf(res.pdf, 'T3-06 output PDF');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-07: F2.4 x F2.7
  // =========================================================================
  {
    id: 'T3-07',
    feature: 'F2.4',
    features: ['F2.4', 'F2.7'],
    name: 'chapterbib with \\include{chapters/ch1} and \\include{chapters/ch2} mirrors subdirs and runs BibTeX on sub-aux files',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{book}',
            '\\usepackage{chapterbib}',
            '\\begin{document}',
            '\\include{chapters/ch1}',
            '\\include{chapters/ch2}',
            '\\end{document}'
          ].join('\n') + '\n',
          'chapters/ch1.tex': '\\chapter{One}\nCite \\cite{k1}.\n\\bibliography{refs}\n',
          'chapters/ch2.tex': '\\chapter{Two}\nCite \\cite{k1}.\n\\bibliography{refs}\n',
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
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected chapterbib build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-07 output PDF');
        const bibCalls = findInvocations(trace, 'bibtex');
        const targets = bibCalls.map((c) => String(c.docArg || c.argv.join(' ')));
        assert.ok(
          targets.some((t) => t.includes('ch1')),
          `Expected bibtex invocation for chapters/ch1.aux, got: ${JSON.stringify(targets)}`
        );
        assert.ok(
          targets.some((t) => t.includes('ch2')),
          `Expected bibtex invocation for chapters/ch2.aux, got: ${JSON.stringify(targets)}`
        );
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'chapters', 'ch1.bbl')), 'Expected chapters/ch1.bbl');
        assert.ok(fs.existsSync(path.join(res.cacheDirectory, 'chapters', 'ch2.bbl')), 'Expected chapters/ch2.bbl');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-08: F2.4 x F2.5
  // =========================================================================
  {
    id: 'T3-08',
    feature: 'F2.4',
    features: ['F2.4', 'F2.5'],
    name: '\\include{chapters/ch1} in outputMode = inplace writes sub-aux in place and clean(false) preserves sources & PDF',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{book}',
            '\\begin{document}',
            '\\include{chapters/ch1}',
            '\\end{document}'
          ].join('\n') + '\n',
          'chapters/ch1.tex': '\\chapter{Inplace}\nContent.\n'
        }
      });
      const tc = createFakeToolchain({ preset: 'texlive-full', config: { requireInplace: true } });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: { 'build.engine': 'pdflatex', 'build.outputMode': 'inplace' }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected inplace build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(path.join(ws.projectDir, 'main.pdf'), 'T3-08 inplace main.pdf');
        for (const call of findInvocations(trace, 'pdflatex')) {
          assert.ok(
            !call.argv.some((a) => a.startsWith('-output-directory')),
            `Inplace mode must not pass -output-directory: ${JSON.stringify(call.argv)}`
          );
        }
        const subAux = path.join(ws.projectDir, 'chapters', 'ch1.aux');
        assert.ok(fs.existsSync(subAux), 'Expected chapters/ch1.aux in place');

        const cleaned = env.compiler.clean(false);
        assert.equal(cleaned.ok, true, `Expected clean(false) ok, got: ${JSON.stringify(cleaned)}`);
        assert.equal(fs.existsSync(subAux), false, 'clean(false) must remove chapters/ch1.aux');
        assert.equal(fs.existsSync(path.join(ws.projectDir, 'chapters', 'ch1.tex')), true, 'clean(false) must preserve ch1.tex');
        assert.equal(fs.existsSync(path.join(ws.projectDir, 'main.tex')), true, 'clean(false) must preserve main.tex');
        assertValidPdf(path.join(ws.projectDir, 'main.pdf'), 'T3-08 main.pdf preserved after clean(false)');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-09: F2.5 x F2.15
  // =========================================================================
  {
    id: 'T3-09',
    feature: 'F2.5',
    features: ['F2.5', 'F2.15'],
    name: 'minted (shellEscape = always) + build.extraArgs deduplicates -shell-escape and places all flags before docArg',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{article}',
            '\\usepackage{minted}',
            '\\begin{document}',
            '\\begin{minted}{python}',
            'x = 1',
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
            'build.shellEscape': 'always',
            'build.extraArgs': '-draftmode -shell-escape'
          }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected minted + extraArgs build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-09 output PDF');
        const calls = findInvocations(trace, 'pdflatex');
        assert.ok(calls.length >= 1, 'Expected pdflatex invocations');
        for (const call of calls) {
          assertArgBeforeDoc(call, '-shell-escape', 'T3-09 -shell-escape before doc');
          assertArgBeforeDoc(call, '-draftmode', 'T3-09 -draftmode before doc');
          const shellEscapeCount = call.argv.filter((a) => a === '-shell-escape').length;
          assert.equal(shellEscapeCount, 1, `Expected -shell-escape deduplicated to 1, got ${shellEscapeCount}: ${JSON.stringify(call.argv)}`);
        }
        assertNoTempConsoleLogs(res.cacheDirectory, 'T3-09 temp console logs');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-10: F2.5 x F2.16
  // =========================================================================
  {
    id: 'T3-10',
    feature: 'F2.5',
    features: ['F2.5', 'F2.16'],
    name: 'minted project (shellEscape = always) skips .fmt precompilation even when precompilePreamble = true',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{article}',
            '\\usepackage{amsmath}',
            '\\usepackage{minted}',
            '\\begin{document}',
            'Hello minted.',
            '\\end{document}'
          ].join('\n') + '\n'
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
            'build.engine': 'pdflatex',
            'build.shellEscape': 'always',
            'build.precompilePreamble': true
          }
        });
        const res = await env.compiler.build();
        // Allow any stray background task a tick to fire if buggy
        await new Promise((r) => setTimeout(r, 200));
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-10 output PDF');
        const iniCalls = findInvocations(trace, 'pdflatex').filter((c) => c.argv.includes('-ini'));
        assert.equal(iniCalls.length, 0, 'minted project must NEVER spawn -ini precompilation');
        const fmtCalls = findInvocations(trace, 'pdflatex').filter((c) => c.argv.some((a) => a.startsWith('-fmt=')));
        assert.equal(fmtCalls.length, 0, 'minted project must NEVER load -fmt=');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-11: F2.6 x F2.7
  // =========================================================================
  {
    id: 'T3-11',
    feature: 'F2.6',
    features: ['F2.6', 'F2.7'],
    name: 'Non-ASCII path with biblatex/biber failure triggers mid-build ASCII cache fallback and artifact migration',
    run: async () => {
      const ws = await createTestWorkspace({
        projectSubdir: '文献测试',
        files: {
          'main.tex': [
            '\\documentclass{article}',
            '\\usepackage[backend=biber]{biblatex}',
            '\\addbibresource{refs.bib}',
            '\\begin{document}',
            'Citation \\cite{k1}.',
            '\\printbibliography',
            '\\end{document}'
          ].join('\n') + '\n',
          'refs.bib': SAMPLE_BIB
        }
      });
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { biberNonAsciiError: true }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'auto' }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected mid-build biber fallback ok, got: ${JSON.stringify(res)}`);
        assert.equal(res.cacheFallback, true, 'Expected cacheFallback === true after biber non-ASCII error');
        assert.ok(!/[^\x20-\x7e]/.test(res.cacheDirectory), `Fallback cache must be ASCII: ${res.cacheDirectory}`);
        const biberCalls = findInvocations(trace, 'biber');
        assert.ok(biberCalls.length >= 2, `Expected initial failed biber + ASCII retry, got ${biberCalls.length}`);
        const lastBiber = biberCalls[biberCalls.length - 1];
        assert.equal(lastBiber.exitCode, 0, 'Retry biber in ASCII cache must succeed');
        assert.ok(!/[^\x20-\x7e]/.test(lastBiber.outDir), `Retry biber outDir must be ASCII: ${lastBiber.outDir}`);
        assertValidPdf(res.pdf, 'T3-11 output PDF');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-12: F2.6 x F2.9
  // =========================================================================
  {
    id: 'T3-12',
    feature: 'F2.6',
    features: ['F2.6', 'F2.9'],
    name: 'Non-ASCII path with \\makeindex and \\makeglossaries runs index/glossary tools against the ASCII fallback cache',
    run: async () => {
      const ws = await createTestWorkspace({
        projectSubdir: '索引测试',
        files: {
          'main.tex': [
            '\\documentclass{article}',
            '\\usepackage{makeidx}',
            '\\usepackage{glossaries}',
            '\\makeindex',
            '\\makeglossaries',
            '\\begin{document}',
            'Index \\index{TeXora}.',
            '\\printindex',
            '\\printglossary',
            '\\end{document}'
          ].join('\n') + '\n'
        }
      });
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { nonAsciiErrorMode: 'putenv' }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: { 'build.engine': 'xelatex' }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected build ok, got: ${JSON.stringify(res)}`);
        assert.equal(res.cacheFallback, true, 'Expected ASCII cache fallback');
        const idxCalls = findInvocations(trace, 'makeindex');
        const gloCalls = findInvocations(trace, /^makeglossaries/);
        assert.ok(idxCalls.length >= 1, 'Expected makeindex invocation');
        assert.ok(gloCalls.length >= 1, 'Expected makeglossaries invocation');
        assert.ok(
          !/[^\x20-\x7e]/.test(idxCalls[idxCalls.length - 1].outDir),
          `makeindex must operate on ASCII fallback cache, got outDir=${idxCalls[idxCalls.length - 1].outDir}`
        );
        assert.ok(
          !/[^\x20-\x7e]/.test(gloCalls[gloCalls.length - 1].outDir),
          `makeglossaries must operate on ASCII fallback cache, got outDir=${gloCalls[gloCalls.length - 1].outDir}`
        );
        assertValidPdf(res.pdf, 'T3-12 output PDF');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-13: F2.7 x F2.9
  // =========================================================================
  {
    id: 'T3-13',
    feature: 'F2.7',
    features: ['F2.7', 'F2.9'],
    name: 'Combined biber + makeindex + makeglossaries converges in 4 TeX passes under maxRuns = 6',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{book}',
            '\\usepackage[backend=biber]{biblatex}',
            '\\usepackage{makeidx}',
            '\\usepackage{glossaries}',
            '\\addbibresource{refs.bib}',
            '\\makeindex',
            '\\makeglossaries',
            '\\begin{document}',
            'Cite \\cite{k1}, index \\index{TeXora}.',
            '\\printbibliography',
            '\\printindex',
            '\\printglossary',
            '\\end{document}'
          ].join('\n') + '\n',
          'refs.bib': SAMPLE_BIB
        }
      });
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { convergeAfterPass: 4 }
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
            'build.maxRuns': 6
          }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected combined build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-13 output PDF');
        assert.ok(findInvocations(trace, 'biber').length >= 1, 'Expected biber invocation');
        assert.ok(findInvocations(trace, 'makeindex').length >= 1, 'Expected makeindex invocation');
        assert.ok(findInvocations(trace, /^makeglossaries/).length >= 1, 'Expected makeglossaries invocation');
        const texPasses = findInvocations(trace, 'pdflatex').filter((c) => !c.argv.includes('-ini'));
        assert.ok(
          texPasses.length >= 4 && texPasses.length <= 5,
          `Expected 4-5 pdflatex passes (exceeding legacy 3-pass cap & early-exiting before 6), got ${texPasses.length}`
        );
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-14: F2.7 x F2.14
  // =========================================================================
  {
    id: 'T3-14',
    feature: 'F2.7',
    features: ['F2.7', 'F2.14'],
    name: 'Custom tex.bibinputs and tex.bstinputs resolve external .bib and .bst with trailing delimiter preserved',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{article}',
            '\\begin{document}',
            'Ref \\cite{k1}.',
            '\\bibliographystyle{customstyle}',
            '\\bibliography{external_refs}',
            '\\end{document}'
          ].join('\n') + '\n'
        }
      });
      const extBibDir = path.join(ws.baseDir, 'ext_bibs');
      const extBstDir = path.join(ws.baseDir, 'ext_bsts');
      await fsp.mkdir(extBibDir, { recursive: true });
      await fsp.mkdir(extBstDir, { recursive: true });
      await fsp.writeFile(path.join(extBibDir, 'external_refs.bib'), SAMPLE_BIB, 'utf8');
      await fsp.writeFile(path.join(extBstDir, 'customstyle.bst'), '% custom bst\n', 'utf8');

      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { requireBst: 'customstyle.bst' }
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
            'build.bibliography': 'bibtex',
            'tex.bibinputs': extBibDir,
            'tex.bstinputs': extBstDir
          }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected build with external BIBINPUTS/BSTINPUTS ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-14 output PDF');
        const bibCalls = findInvocations(trace, 'bibtex');
        assert.ok(bibCalls.length >= 1, 'Expected bibtex invocation');
        const bibEnv = bibCalls[0].env;
        assert.ok(
          bibEnv.BIBINPUTS && bibEnv.BIBINPUTS.includes(extBibDir) && bibEnv.BIBINPUTS.endsWith(path.delimiter),
          `Expected BIBINPUTS to include ${extBibDir} and end with ${JSON.stringify(path.delimiter)}, got ${JSON.stringify(bibEnv.BIBINPUTS)}`
        );
        assert.ok(
          bibEnv.BSTINPUTS && bibEnv.BSTINPUTS.includes(extBstDir) && bibEnv.BSTINPUTS.endsWith(path.delimiter),
          `Expected BSTINPUTS to include ${extBstDir} and end with ${JSON.stringify(path.delimiter)}, got ${JSON.stringify(bibEnv.BSTINPUTS)}`
        );
        assert.equal(bibEnv.openout_any, 'a', 'Expected openout_any=a for bibtex');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-15: F2.8 x F2.10
  // =========================================================================
  {
    id: 'T3-15',
    feature: 'F2.8',
    features: ['F2.8', 'F2.10'],
    name: '.latexmkrc $out_dir = build locates PDF & log and classifies -file-line-error warnings without false errors',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          '.latexmkrc': "$out_dir = 'build';\n$pdf_mode = 1;\n",
          'main.tex': [
            '\\documentclass{article}',
            '\\begin{document}',
            'Custom out_dir with warnings.',
            '\\end{document}'
          ].join('\n') + '\n'
        }
      });
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: {
          customLogLines: [
            "./main.tex:12: Package hyperref Warning: Token not allowed in a PDF string.",
            "./main.tex:18: LaTeX Warning: Reference `fig:1' on page 1 undefined."
          ]
        }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: { 'build.engine': 'pdflatex', 'build.recipe': 'auto' }
        });
        const res = await env.compiler.build();
        assert.equal(res.ok, true, `Expected .latexmkrc $out_dir build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-15 build/main.pdf');
        assert.ok(
          fs.existsSync(path.join(ws.projectDir, 'build', 'main.pdf')),
          'Expected latexmk to output main.pdf into $out_dir = build/'
        );
        assert.equal(res.errorCount, 0, `Expected 0 false errors from warnings, got: ${JSON.stringify(res.problems)}`);
        assert.ok(
          res.warningCount >= 2,
          `Expected >= 2 warnings parsed from build/main.log, got ${res.warningCount}`
        );
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-16: F2.9 x F2.10
  // =========================================================================
  {
    id: 'T3-16',
    feature: 'F2.9',
    features: ['F2.9', 'F2.10'],
    name: 'Transient pass-1 error recovered after makeindex + pass-3 convergence returns ok = true',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{article}',
            '\\usepackage{makeidx}',
            '\\makeindex',
            '\\begin{document}',
            'Entry \\index{TeXora}.',
            '\\printindex',
            '\\end{document}'
          ].join('\n') + '\n'
        }
      });
      const tc = createFakeToolchain({
        preset: 'texlive-full',
        config: { failPass1RecoverPass2: true, convergeAfterPass: 3 }
      });
      let env = null;
      try {
        env = await createHeadlessCompilerEnv({
          projectDir: ws.projectDir,
          userDataDir: ws.userDataDir,
          fallbackCacheRoot: ws.fallbackCacheRoot,
          toolchain: tc,
          settingsPatch: { 'build.engine': 'pdflatex', 'build.maxRuns': 5 }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        const texCalls = findInvocations(trace, 'pdflatex').filter((c) => !c.argv.includes('-ini'));
        assert.ok(texCalls.length >= 2, `Expected >= 2 passes, got ${texCalls.length}`);
        assert.equal(texCalls[0].exitCode, 1, 'Pass 1 must have exited 1 (transient failure)');
        assert.equal(texCalls[texCalls.length - 1].exitCode, 0, 'Final pass must exit 0');
        assert.ok(findInvocations(trace, 'makeindex').length >= 1, 'Expected makeindex to run');
        assert.equal(res.ok, true, `Recovered build must return ok === true, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-16 recovered PDF');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-17: F2.10 x F2.13
  // =========================================================================
  {
    id: 'T3-17',
    feature: 'F2.10',
    features: ['F2.10', 'F2.13'],
    name: '-file-line-error missing IEEEtran.cls triggers mpm --find-package + auto-install + auto-retry success',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass[conference]{IEEEtran}',
            '\\begin{document}',
            'IEEE paper body.',
            '\\end{document}'
          ].join('\n') + '\n'
        }
      });
      const tc = createFakeToolchain({
        preset: 'miktex-full',
        config: {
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
          settingsPatch: {
            'build.engine': 'pdflatex',
            'build.autoInstallMissing': 'auto',
            'build.miktexAutoInstall': 'always'
          }
        });
        const res = await env.compiler.build();
        const trace = tc.readTrace();

        assert.equal(res.ok, true, `Expected auto-install retry to succeed, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-17 output PDF');
        const pdfCalls = findInvocations(trace, 'pdflatex').filter((c) => !c.argv.includes('-ini'));
        assert.ok(pdfCalls.length >= 2, `Expected initial failed pdflatex + retried pdflatex, got ${pdfCalls.length}`);
        assert.notEqual(pdfCalls[0].exitCode, 0, 'Initial pdflatex must fail on missing IEEEtran.cls');
        assert.equal(pdfCalls[pdfCalls.length - 1].exitCode, 0, 'Retried pdflatex must succeed after auto-install');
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
  // T3-18: F2.11 x F2.2
  // =========================================================================
  {
    id: 'T3-18',
    feature: 'F2.11',
    features: ['F2.11', 'F2.2'],
    name: 'GBK-encoded main.tex with % !TeX encoding = GBK and % !TeX program = xelatex round-trips losslessly and compiles via xelatex',
    run: async () => {
      // Raw GBK bytes for "中文测试" = d6d0cec4b2e2cad4 (rejects strict UTF-8)
      const gbkMain = Buffer.concat([
        Buffer.from('% !TeX encoding = GBK\n% !TeX program = xelatex\n\\documentclass{article}\n\\begin{document}\n', 'ascii'),
        Buffer.from('d6d0cec4b2e2cad4', 'hex'),
        Buffer.from('\n\\end{document}\n', 'ascii')
      ]);
      const ws = await createTestWorkspace({ files: { 'main.tex': gbkMain } });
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
        const readRes = await env.project.read(mainPath);
        assert.equal(readRes.encoding, 'gb18030', `Expected gb18030, got ${readRes.encoding}`);
        assert.ok(readRes.text.includes('中文测试'), `Expected decoded Chinese text, got ${JSON.stringify(readRes.text)}`);
        assert.equal(readRes.magic?.program, 'xelatex', `Expected magic.program === 'xelatex', got ${JSON.stringify(readRes.magic)}`);

        const edited = readRes.text.replace('中文测试', '中文测试更新');
        await env.project.write(mainPath, edited);

        // Verify disk bytes are still authentic GB18030 (rejects strict UTF-8, decodes losslessly via gb18030)
        const rawDisk = fs.readFileSync(mainPath);
        assert.throws(
          () => new TextDecoder('utf-8', { fatal: true }).decode(rawDisk),
          'Edited GBK file must NOT be silently overwritten as UTF-8'
        );
        const redecoded = new TextDecoder('gb18030', { fatal: true }).decode(rawDisk);
        assert.ok(redecoded.includes('中文测试更新'), 'GB18030 bytes on disk must contain updated Chinese text');

        const res = await env.compiler.build();
        const trace = tc.readTrace();
        assert.equal(res.ok, true, `Expected build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-18 output PDF');
        assert.ok(findInvocations(trace, 'xelatex').length >= 1, 'Expected xelatex from magic comment in GBK file');
        assert.equal(findInvocations(trace, 'pdflatex').length, 0, 'Default pdflatex must NOT run');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-19: F2.11 x F2.12
  // =========================================================================
  {
    id: 'T3-19',
    feature: 'F2.11',
    features: ['F2.11', 'F2.12'],
    name: 'UTF-16LE BOM main.tex is not treated as binary, detected as root, decoded losslessly, and compiled',
    run: async () => {
      const { isBinaryBuffer } = loadModule('electron/lib/encoding.js');
      const utf16Text = '\\documentclass{article}\n\\begin{document}\nHello 中文 UTF16\n\\end{document}\n';
      const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Text, 'utf16le')]);

      assert.equal(isBinaryBuffer(utf16Buf, 'main.tex'), false, 'UTF-16LE with BOM must NOT be classified as binary');

      const ws = await createTestWorkspace({
        files: {
          'main.tex': utf16Buf,
          'chapters/ch1.tex': '% chapter fragment without documentclass\nSection body.\n'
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
          settingsPatch: { 'build.engine': 'xelatex' }
        });
        const mainPath = path.join(ws.projectDir, 'main.tex');
        const detectedRoot = await env.project.detectRootFile(ws.projectDir);
        assert.equal(
          path.resolve(detectedRoot),
          path.resolve(mainPath),
          `Expected detectRootFile to find UTF-16LE main.tex, got ${detectedRoot}`
        );

        const readRes = await env.project.read(mainPath);
        assert.ok(!readRes.binary, 'ProjectService.read must not return binary: true for UTF-16LE');
        assert.equal(readRes.encoding, 'utf-16le');
        assert.equal(readRes.bom, true);
        assert.ok(readRes.text.includes('Hello 中文 UTF16'));

        const res = await env.compiler.build();
        assert.equal(res.ok, true, `Expected UTF-16LE build ok, got: ${JSON.stringify(res)}`);
        assertValidPdf(res.pdf, 'T3-19 output PDF');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-20: F2.1 x F2.12
  // =========================================================================
  {
    id: 'T3-20',
    feature: 'F2.1',
    features: ['F2.1', 'F2.12'],
    name: 'Cross-engine .cls in assets.styles does not mis-switch engine, and compileTarget = active builds paper2.tex',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'mytemplate.cls': [
            '% 中文模板说明文件',
            '\\NeedsTeXFormat{LaTeX2e}',
            '\\ProvidesClass{mytemplate}',
            '\\ifLuaTeX\\RequirePackage{luatexbase}\\fi',
            '\\LoadClass{article}'
          ].join('\n') + '\n',
          'paper1.tex': '\\documentclass{mytemplate}\n\\begin{document}\nFirst paper.\n\\end{document}\n',
          'paper2.tex': '\\documentclass{mytemplate}\n\\begin{document}\nSecond paper.\n\\end{document}\n'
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
          settingsPatch: { 'build.engine': 'pdflatex', 'build.compileTarget': 'active', 'build.pdfInRoot': true }
        });

        const assets = await env.project.assets();
        assert.ok(Array.isArray(assets.styles), 'assets() must expose styles array');
        assert.ok(assets.styles.includes('mytemplate.cls'), 'mytemplate.cls must be in assets.styles');
        assert.ok(!assets.tex.includes('mytemplate.cls'), 'mytemplate.cls must NOT be in assets.tex');

        const paper2Path = path.join(ws.projectDir, 'paper2.tex');
        const detectedEngine = await runEngineDetect({
          rootFile: paper2Path,
          projectDir: ws.projectDir,
          project: env.project
        });
        assert.equal(
          detectedEngine,
          'pdflatex',
          `Cross-engine .cls must not switch pure English paper2.tex away from pdflatex, got ${detectedEngine}`
        );

        const res = await env.compiler.build({ file: paper2Path });
        assert.equal(res.ok, true, `Expected paper2 build ok, got: ${JSON.stringify(res)}`);
        assert.equal(path.resolve(res.rootFile), path.resolve(paper2Path), 'compileTarget=active must compile paper2.tex');
        assertValidPdf(path.join(ws.projectDir, 'paper2.pdf'), 'T3-20 paper2.pdf');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-21: F2.13 x F2.14
  // =========================================================================
  {
    id: 'T3-21',
    feature: 'F2.13',
    features: ['F2.13', 'F2.14'],
    name: 'Live MIKTEX_AUTOINSTALL policy change + tex.texinputs refresh takes effect on next build',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{article}',
            '\\usepackage{customshared}',
            '\\begin{document}',
            'Env refresh test.',
            '\\end{document}'
          ].join('\n') + '\n'
        }
      });
      const sharedStyDir = path.join(ws.baseDir, 'shared_sty');
      await fsp.mkdir(sharedStyDir, { recursive: true });
      await fsp.writeFile(path.join(sharedStyDir, 'customshared.sty'), '\\ProvidesPackage{customshared}\n', 'utf8');

      const tc = createFakeToolchain({
        preset: 'miktex-full',
        config: { requireStyleInTexinputs: ['customshared.sty'] }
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
            'build.miktexAutoInstall': 'never',
            'build.autoInstallMissing': 'never'
          }
        });

        // First build: TEXINPUTS not set yet -> fails missing customshared.sty, trace sees MIKTEX_AUTOINSTALL=0
        const res1 = await env.compiler.build();
        const trace1 = tc.readTrace();
        assert.equal(res1.ok, false, 'Build 1 without TEXINPUTS should fail missing customshared.sty');
        const firstTex = findInvocations(trace1, 'pdflatex')[0];
        assert.ok(firstTex, 'Expected pdflatex trace in build 1');
        assert.equal(firstTex.env.MIKTEX_AUTOINSTALL, '0', 'Expected MIKTEX_AUTOINSTALL=0 when policy is never');

        // Live settings update + refreshEnv()
        env.store.set('build.miktexAutoInstall', 'always');
        env.store.set('tex.texinputs', sharedStyDir);
        env.tex.refreshEnv();
        tc.clearTrace();

        const res2 = await env.compiler.build();
        const trace2 = tc.readTrace();
        assert.equal(res2.ok, true, `Build 2 after refreshEnv must succeed, got: ${JSON.stringify(res2)}`);
        assertValidPdf(res2.pdf, 'T3-21 output PDF');
        const secondTex = findInvocations(trace2, 'pdflatex')[0];
        assert.ok(secondTex, 'Expected pdflatex trace in build 2');
        assert.equal(secondTex.env.MIKTEX_AUTOINSTALL, '1', 'Expected MIKTEX_AUTOINSTALL=1 after refreshEnv');
        assert.ok(
          secondTex.env.TEXINPUTS &&
            secondTex.env.TEXINPUTS.includes(sharedStyDir) &&
            secondTex.env.TEXINPUTS.endsWith(path.delimiter),
          `Expected refreshed TEXINPUTS with trailing delimiter, got: ${JSON.stringify(secondTex.env.TEXINPUTS)}`
        );
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-22: F2.15 x F2.16
  // =========================================================================
  {
    id: 'T3-22',
    feature: 'F2.15',
    features: ['F2.15', 'F2.16'],
    name: 'extraArgs before docArg coexists with .fmt preamble precompilation on pdflatex',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'main.tex': [
            '\\documentclass{article}',
            '\\usepackage{amsmath}',
            '\\usepackage{graphicx}',
            '\\begin{document}',
            'Precompiled preamble with extraArgs.',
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
            'build.precompilePreamble': true,
            'build.extraArgs': '-recorder'
          }
        });

        const res1 = await env.compiler.build();
        assert.equal(res1.ok, true, `Build 1 must succeed, got: ${JSON.stringify(res1)}`);
        const fmtFile = await waitForFmtFile(res1.cacheDirectory);
        assert.ok(fs.existsSync(fmtFile), 'Expected .fmt file to be warmed after Build 1');

        tc.clearTrace();
        const res2 = await env.compiler.build({ fastIncremental: true });
        const trace2 = tc.readTrace();
        assert.equal(res2.ok, true, `Build 2 with .fmt + extraArgs must succeed, got: ${JSON.stringify(res2)}`);
        assertValidPdf(res2.pdf, 'T3-22 output PDF');

        const calls = findInvocations(trace2, 'pdflatex').filter((c) => !c.argv.includes('-ini'));
        assert.ok(calls.length >= 1, 'Expected pdflatex call on Build 2');
        assertArgBeforeDoc(calls[0], /^-fmt=/, 'T3-22 -fmt= before docArg');
        assertArgBeforeDoc(calls[0], '-recorder', 'T3-22 -recorder before docArg');
        assertNoTempConsoleLogs(res2.cacheDirectory, 'T3-22 temp console log cleanup');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-23: F2.12 x F2.7
  // =========================================================================
  {
    id: 'T3-23',
    feature: 'F2.12',
    features: ['F2.12', 'F2.7'],
    name: 'Multi-standalone project switches cleanly between BibTeX (paperA.tex) and Biber (paperB.tex) under compileTarget = active',
    run: async () => {
      const ws = await createTestWorkspace({
        files: {
          'paperA.tex': [
            '\\documentclass{article}',
            '\\begin{document}',
            'Paper A cites \\cite{k1}.',
            '\\bibliographystyle{plain}',
            '\\bibliography{refs}',
            '\\end{document}'
          ].join('\n') + '\n',
          'paperB.tex': [
            '\\documentclass{article}',
            '\\usepackage[backend=biber]{biblatex}',
            '\\addbibresource{refs.bib}',
            '\\begin{document}',
            'Paper B cites \\cite{k1}.',
            '\\printbibliography',
            '\\end{document}'
          ].join('\n') + '\n',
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
          settingsPatch: {
            'build.engine': 'pdflatex',
            'build.bibliography': 'auto',
            'build.compileTarget': 'active',
            'build.pdfInRoot': true
          }
        });

        const paperA = path.join(ws.projectDir, 'paperA.tex');
        const paperB = path.join(ws.projectDir, 'paperB.tex');

        const resA = await env.compiler.build({ file: paperA });
        const traceA = tc.readTrace();
        assert.equal(resA.ok, true, `paperA build must succeed, got: ${JSON.stringify(resA)}`);
        assert.equal(path.resolve(resA.rootFile), path.resolve(paperA));
        assert.ok(findInvocations(traceA, 'bibtex').length >= 1, 'paperA must invoke bibtex');
        assert.equal(findInvocations(traceA, 'biber').length, 0, 'paperA must NOT invoke biber');
        assertValidPdf(path.join(ws.projectDir, 'paperA.pdf'), 'T3-23 paperA.pdf');

        tc.clearTrace();
        const resB = await env.compiler.build({ file: paperB });
        const traceB = tc.readTrace();
        assert.equal(resB.ok, true, `paperB build must succeed, got: ${JSON.stringify(resB)}`);
        assert.equal(path.resolve(resB.rootFile), path.resolve(paperB));
        assert.ok(findInvocations(traceB, 'biber').length >= 1, 'paperB must invoke biber');
        assert.equal(findInvocations(traceB, 'bibtex').length, 0, 'paperB must NOT invoke bibtex');
        assertValidPdf(path.join(ws.projectDir, 'paperB.pdf'), 'T3-23 paperB.pdf');
      } finally {
        if (env) env.dispose();
        tc.dispose();
        await ws.dispose();
      }
    }
  },

  // =========================================================================
  // T3-24: F1.1 x F1.2 x F1.3 x F1.4 x F1.5 (Packaging & Bundle Cross-Check)
  // =========================================================================
  {
    id: 'T3-24',
    feature: 'F1.1',
    features: ['F1.1', 'F1.2', 'F1.3', 'F1.4', 'F1.5'],
    name: 'All Part 1 packaging & bundle optimizations coexist cleanly while shipping all runtime electron/lib & locale modules',
    run: async () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
      const build = pkg.build || {};
      const files = Array.isArray(build.files) ? build.files : [];

      // F1.1: docs/licenses kept, docs/**/* & samples/**/* removed, runtime electron/**/* & dist/**/* & skills/**/* kept
      assert.ok(!files.includes('docs/**/*'), 'F1.1: broad docs/**/* must be removed');
      assert.ok(!files.includes('samples/**/*'), 'F1.1: samples/**/* must be removed');
      assert.ok(!files.some((f) => /^!samples\//.test(f)), 'F1.1: redundant !samples/** negation globs must be removed');
      assert.ok(files.includes('docs/licenses/**/*'), 'F1.1: docs/licenses/**/* must be retained');
      assert.ok(files.includes('skills/**/*'), 'F1.1: skills/**/* must be retained');
      assert.ok(files.includes('electron/**/*'), 'F1.1: electron/**/* must be retained for runtime backend');
      assert.ok(files.includes('dist/**/*'), 'F1.1: dist/**/* must be retained for renderer');

      // Ensure key runtime backend files exist under electron/ (covered by electron/**/*)
      for (const rel of [
        'electron/main.js',
        'electron/preload.js',
        'electron/lib/compiler.js',
        'electron/lib/encoding.js',
        'electron/lib/magic-comments.js',
        'electron/lib/texenv.js',
        'electron/locales/en.json',
        'electron/locales/ja.json'
      ]) {
        assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `Expected shipped runtime file ${rel}`);
      }

      // F1.2: electronLanguages pruned to TeXora UI locales including ja
      assert.ok(Array.isArray(build.electronLanguages), 'F1.2: build.electronLanguages must be an array');
      for (const lang of ['en-US', 'zh-CN', 'zh-TW', 'ja']) {
        assert.ok(build.electronLanguages.includes(lang), `F1.2: electronLanguages must include ${lang}`);
      }
      assert.ok(build.electronLanguages.length <= 6, `F1.2: electronLanguages must stay pruned, got ${build.electronLanguages.length}`);

      // F1.3: maximum compression + nsis differentialPackage=false + dmg ULFO
      assert.equal(build.compression, 'maximum', 'F1.3: build.compression must be "maximum"');
      assert.strictEqual(build.nsis?.differentialPackage, false, 'F1.3: build.nsis.differentialPackage must be false');
      assert.equal(build.dmg?.format, 'ULFO', 'F1.3: build.dmg.format must be "ULFO"');

      // F1.4: zero editor.main imports in src/ and dist/ assets present
      const srcJsFiles = walkFiles(path.join(REPO_ROOT, 'src'), (p) => /\.(?:js|mjs)$/.test(p));
      for (const f of srcJsFiles) {
        const text = fs.readFileSync(f, 'utf8');
        assert.ok(!/editor\.main/.test(text), `F1.4: ${path.relative(REPO_ROOT, f)} must not import editor.main`);
      }

      const distDir = path.join(REPO_ROOT, 'dist');
      const distAssetsDir = path.join(distDir, 'assets');
      assert.ok(fs.existsSync(distDir) && fs.existsSync(distAssetsDir), 'dist/assets must be built (fail loudly if missing)');

      const assetNames = fs.readdirSync(distAssetsDir);
      const monacoChunk = assetNames.find((f) => /^monaco-.*\.js$/.test(f) && !/worker/i.test(f));
      assert.ok(monacoChunk, 'F1.4: expected dist/assets/monaco-*.js chunk');
      const monacoBody = fs.readFileSync(path.join(distAssetsDir, monacoChunk), 'utf8');
      assert.ok(monacoBody.includes('createDiffEditor'), 'F1.4: lean Monaco bundle must retain createDiffEditor');
      assert.ok(!assetNames.some((f) => /^(?:ts|json|css|html)\.worker/i.test(f)), 'F1.4: no extraneous language workers');

      // F1.5: KaTeX woff2-only & PDF.js fallback deleted while WASM & Saira/codicon fonts remain
      assert.equal(assetNames.filter((f) => /^KaTeX_.*\.woff$/i.test(f)).length, 0, 'F1.5: zero KaTeX .woff files');
      assert.equal(assetNames.filter((f) => /^KaTeX_.*\.ttf$/i.test(f)).length, 0, 'F1.5: zero KaTeX .ttf files');
      assert.ok(assetNames.some((f) => /^KaTeX_.*\.woff2$/i.test(f)), 'F1.5: KaTeX .woff2 fonts must exist');
      assert.ok(assetNames.some((f) => /^codicon-.*\.ttf$/i.test(f)), 'F1.5: codicon .ttf must be preserved');
      assert.ok(fs.existsSync(path.join(distDir, 'fonts', 'Saira.ttf')), 'F1.5: dist/fonts/Saira.ttf must be preserved');
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, 'src', 'public', 'pdfjs', 'wasm', 'openjpeg_nowasm_fallback.js')),
        false,
        'F1.5: openjpeg_nowasm_fallback.js must be removed from src/public/pdfjs/wasm/'
      );
      assert.equal(
        fs.existsSync(path.join(distDir, 'pdfjs', 'wasm', 'openjpeg_nowasm_fallback.js')),
        false,
        'F1.5: openjpeg_nowasm_fallback.js must be absent from dist/pdfjs/wasm/'
      );
      assert.ok(fs.existsSync(path.join(distDir, 'pdfjs', 'wasm', 'openjpeg.wasm')), 'F1.5: openjpeg.wasm must remain');
    }
  }
];

module.exports = {
  tier: 3,
  suite: 'pairwise-combinations',
  tests
};
