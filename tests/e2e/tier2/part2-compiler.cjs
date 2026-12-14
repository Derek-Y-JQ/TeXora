'use strict';
/**
 * TeXora E2E Suite — Tier 2 (Boundary, Edge & Negative): Core Compiler Pipeline
 * Covers 10 features: F2.3, F2.4, F2.5, F2.6, F2.7, F2.8, F2.9, F2.10, F2.15, F2.16 (50 tests).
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
  withTempDir,
  createTestWorkspace,
  createHeadlessCompilerEnv,
  loadModule
} = require('../harness/workspace');
const {
  assertValidPdf,
  findInvocations,
  assertArgBeforeDoc,
  assertNoTempConsoleLogs,
  waitForCondition
} = require('../harness/assertions');

const {
  extractPrecompilablePreamble,
  splitArgs
} = loadModule('electron/lib/compiler.js');
const { Store } = loadModule('electron/lib/store.js');
const {
  shellEscapeEnabled,
  detectSpecialPackages,
  projectKey
} = loadModule('electron/lib/code-tools.js');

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

function listAnyFmtFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  try {
    return fs.readdirSync(dir).filter((f) => /\.fmt$/i.test(f)).sort();
  } catch {
    return [];
  }
}

const tests = [
  // =========================================================================
  // F2.3 — DVI Toolchains & latexmk $pdf_mode (Boundary / Edge / Negative)
  // =========================================================================
  {
    id: 'F2.3-T2-01',
    feature: 'F2.3',
    features: ['F2.3'],
    name: 'Invariant: .latexmkrc without $pdf_mode/$dvi_mode/$postscript_mode still passes -xelatex (and not -halt-on-error=0)',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': SIMPLE_DOC,
          'latexmkrc': '$biber = "biber %O %S";\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true, got ${res.transcriptTail}`);
        const calls = findInvocations(toolchain.readTrace(), 'latexmk');
        assert.equal(calls.length, 1);
        assert.ok(calls[0].argv.includes('-xelatex'), `expected -xelatex in argv=${JSON.stringify(calls[0].argv)}`);
        assert.ok(!calls[0].argv.includes('-halt-on-error=0'), `must not pass -halt-on-error=0; argv=${JSON.stringify(calls[0].argv)}`);
      });
    }
  },
  {
    id: 'F2.3-T2-02',
    feature: 'F2.3',
    features: ['F2.3'],
    name: '.latexmkrc with commented-out # $pdf_mode = 3 does NOT suppress -xelatex engine flag',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': '# $pdf_mode = 3;\n# $dvi_mode = 1;\n$clean_ext = "bbl nav snm";\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected ok=true, got ${res.transcriptTail}`);
        const calls = findInvocations(toolchain.readTrace(), 'latexmk');
        assert.equal(calls.length, 1);
        assert.ok(
          calls[0].argv.includes('-xelatex'),
          `commented # $pdf_mode must NOT suppress -xelatex; argv=${JSON.stringify(calls[0].argv)}`
        );
      });
    }
  },
  {
    id: 'F2.3-T2-03',
    feature: 'F2.3',
    features: ['F2.3'],
    name: 'latex-dvips missing dvips binary fails gracefully with clear diagnostic mentioning dvips',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-no-dvips',
        isolatePath: true,
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'latex-dvips', 'build.recipe': 'auto' }
      }, async ({ compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, false, 'build must fail when dvips is missing');
        assert.ok(!res.partialOk, 'missing dvips must not set partialOk');
        const combined = [
          res.transcriptTail || '',
          res.failedStep?.detail || '',
          res.failedStep?.name || '',
          ...(res.problems || []).map((p) => `${p.message || ''} ${p.detail || ''}`)
        ].join('\n');
        assert.match(combined, /dvips/i, `expected diagnostic mentioning dvips; got ${JSON.stringify(combined)}`);
      });
    }
  },
  {
    id: 'F2.3-T2-04',
    feature: 'F2.3',
    features: ['F2.3'],
    name: 'latex engine alias selects available DVI converter (dvips+ps2pdf when no dvipdfmx, and dvipdfmx when no dvips)',
    run: async () => {
      // Case A: only dvips + ps2pdf available
      await withCompilerScenario({
        preset: 'texlive-dvips-only',
        isolatePath: true,
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const resA = await compiler.build({ engine: 'latex' });
        assert.equal(resA.ok, true, `latex alias on dvips-only failed: ${resA.transcriptTail}`);
        const traceA = toolchain.readTrace();
        assert.ok(findInvocations(traceA, 'latex').length >= 1, 'expected latex invocation');
        assert.ok(findInvocations(traceA, 'dvips').length >= 1, 'expected dvips invocation when dvipdfmx absent');
        assert.ok(findInvocations(traceA, /^(?:ps2pdf|gs)$/).length >= 1, 'expected ps2pdf/gs invocation');
        assertValidPdf(resA.pdf, 'F2.3-T2-04 Case A PDF');
      });

      // Case B: only dvipdfmx available
      await withCompilerScenario({
        preset: 'texlive-no-dvips',
        isolatePath: true,
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const resB = await compiler.build({ engine: 'latex' });
        assert.equal(resB.ok, true, `latex alias on no-dvips failed: ${resB.transcriptTail}`);
        const traceB = toolchain.readTrace();
        assert.ok(findInvocations(traceB, 'latex').length >= 1, 'expected latex invocation');
        assert.ok(findInvocations(traceB, 'dvipdfmx').length >= 1, 'expected dvipdfmx invocation when dvips absent');
        assertValidPdf(resB.pdf, 'F2.3-T2-04 Case B PDF');
      });
    }
  },
  {
    id: 'F2.3-T2-05',
    feature: 'F2.3',
    features: ['F2.3'],
    name: 'DVI converter (dvipdfmx) non-zero exit fails the build even though latex produced .dvi',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { dvipdfmxFail: true },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'latex-dvipdfmx', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, false, 'build must fail when dvipdfmx exits non-zero');
        assert.ok(!res.partialOk, 'failed dvipdfmx must not set partialOk');
        const trace = toolchain.readTrace();
        assert.ok(findInvocations(trace, 'latex').length >= 1, 'latex pass must have run');
        assert.ok(findInvocations(trace, 'dvipdfmx').length >= 1, 'dvipdfmx must have been invoked');
        const stepName = `${res.failedStep?.name || ''} ${res.failedStep?.detail || ''} ${res.transcriptTail || ''}`;
        assert.match(stepName, /dvipdfmx/i, `failedStep/transcript must identify dvipdfmx; got ${JSON.stringify(stepName)}`);
      });
    }
  },

  // =========================================================================
  // F2.4 — Subdirectory Mirroring for \include (Boundary / Edge / Negative)
  // =========================================================================
  {
    id: 'F2.4-T2-01',
    feature: 'F2.4',
    features: ['F2.4'],
    name: '\\include{generated/ch} creates mirrored cache subdir even when generated/ does not yet exist in project tree',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{book}\n\\begin{document}\n\\include{generated/ch}\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `expected mirrored generated/ dir from \\include parsing; got ${res.transcriptTail}`);
        assert.ok(
          fs.existsSync(path.join(projectDir, '.latex_cache', 'generated')),
          'expected .latex_cache/generated to be created from \\include directive'
        );
      });
    }
  },
  {
    id: 'F2.4-T2-02',
    feature: 'F2.4',
    features: ['F2.4'],
    name: 'Ignored directories (.git, node_modules, dist, .latex_cache) are NOT mirrored into .latex_cache',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{book}\n\\begin{document}\n\\include{chapters/ch1}\n\\end{document}\n',
          'chapters/ch1.tex': '\\chapter{One}\n',
          '.git/objects/info.txt': 'git',
          'node_modules/pkg/index.js': 'module.exports = {};',
          'dist/assets/app.js': 'console.log(1);'
        },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `build failed: ${res.transcriptTail}`);
        const cache = path.join(projectDir, '.latex_cache');
        assert.ok(fs.existsSync(path.join(cache, 'chapters')), 'chapters/ must be mirrored');
        assert.equal(fs.existsSync(path.join(cache, '.git')), false, '.git must NOT be mirrored into cache');
        assert.equal(fs.existsSync(path.join(cache, 'node_modules')), false, 'node_modules must NOT be mirrored into cache');
        assert.equal(fs.existsSync(path.join(cache, '.latex_cache')), false, '.latex_cache must NOT recurse into itself');
      });
    }
  },
  {
    id: 'F2.4-T2-03',
    feature: 'F2.4',
    features: ['F2.4'],
    name: 'Path traversal \\include{../../outside_escape/evil} never creates directories outside cache',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{book}\n\\begin{document}\n\\include{../../outside_escape/evil}\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ compiler, ws }) => {
        // Build may fail (since evil.aux is outside cache and not mirrored) — that is expected!
        await compiler.build();
        assert.equal(
          fs.existsSync(path.join(ws.baseDir, 'outside_escape')),
          false,
          'mirroring MUST NOT create ../../outside_escape inside ws.baseDir'
        );
        assert.equal(
          fs.existsSync(path.join(path.dirname(ws.baseDir), 'outside_escape')),
          false,
          'mirroring MUST NOT escape above ws.baseDir'
        );
      });
    }
  },
  {
    id: 'F2.4-T2-04',
    feature: 'F2.4',
    features: ['F2.4'],
    name: '\\tikzexternalize[prefix=tikz-cache/] mirrors tikz-cache/ subdirectory inside cache',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { allowShellEscapePackages: true },
        files: {
          'main.tex':
            '\\documentclass{article}\n' +
            '\\usepackage{tikz}\n' +
            '\\usetikzlibrary{external}\n' +
            '\\tikzexternalize[prefix=tikz-cache/]\n' +
            '\\begin{document}\nHello TikZ.\n\\end{document}\n'
        },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.shellEscape': 'always',
          'build.outputMode': 'cache'
        }
      }, async ({ compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `tikzexternalize build failed: ${res.transcriptTail}`);
        const mirrored = path.join(res.cacheDirectory, 'tikz-cache');
        assert.ok(fs.existsSync(mirrored), `expected mirrored tikz-cache directory at ${mirrored}`);
      });
    }
  },
  {
    id: 'F2.4-T2-05',
    feature: 'F2.4',
    features: ['F2.4'],
    name: 'Symlink loop inside project directory does not cause infinite recursion or ELOOP crash',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{book}\n\\begin{document}\n\\include{chapters/ch1}\n\\end{document}\n',
          'chapters/ch1.tex': '\\chapter{Loop Test}\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ compiler, projectDir }) => {
        const loopLink = path.join(projectDir, 'loop');
        fs.symlinkSync('.', loopLink, 'dir');
        try {
          const res = await compiler.build();
          assert.equal(res.ok, true, `build with symlink loop failed: ${res.transcriptTail}`);
          assert.equal(
            fs.existsSync(path.join(projectDir, '.latex_cache', 'loop', 'loop')),
            false,
            'symlink loop must not be recursively mirrored into cache'
          );
        } finally {
          try { fs.unlinkSync(loopLink); } catch {}
        }
      });
    }
  },

  // =========================================================================
  // F2.5 — -shell-escape & -output-directory Compatibility (Boundary / Edge / Negative)
  // =========================================================================
  {
    id: 'F2.5-T2-01',
    feature: 'F2.5',
    features: ['F2.5'],
    name: 'build.shellEscape = "ask" on untrusted minted project omits -shell-escape and reports needsShellEscape: true',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{minted}\n\\begin{document}\nCode.\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.shellEscape': 'ask' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, false, 'untrusted minted project must not succeed without -shell-escape');
        assert.equal(res.needsShellEscape, true, `expected needsShellEscape=true, got ${JSON.stringify({ ok: res.ok, needsShellEscape: res.needsShellEscape })}`);
        const calls = findInvocations(toolchain.readTrace(), 'xelatex');
        for (const c of calls) {
          assert.ok(!c.argv.includes('-shell-escape'), `untrusted project must NEVER receive -shell-escape; argv=${JSON.stringify(c.argv)}`);
        }
      });
    }
  },
  {
    id: 'F2.5-T2-02',
    feature: 'F2.5',
    features: ['F2.5'],
    name: 'build.shellEscape = "never" blocks -shell-escape even when project is in mintedProjects and shellEscapeProjects',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{minted}\n\\begin{document}\nCode.\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.shellEscape': 'never' }
      }, async ({ toolchain, compiler, store, projectDir }) => {
        const key = projectKey(projectDir);
        store.set('code.mintedProjects', { [key]: true });
        store.set('build.shellEscapeProjects', { [key]: true });
        assert.equal(shellEscapeEnabled(store, projectDir), false, 'policy=never must override trusted project maps');

        const res = await compiler.build();
        assert.equal(res.ok, false, 'minted build must fail when policy=never blocks -shell-escape');
        const calls = findInvocations(toolchain.readTrace(), 'xelatex');
        assert.ok(calls.length >= 1);
        for (const c of calls) {
          assert.ok(!c.argv.includes('-shell-escape'), `policy=never must NEVER pass -shell-escape; argv=${JSON.stringify(c.argv)}`);
        }
      });
    }
  },
  {
    id: 'F2.5-T2-03',
    feature: 'F2.5',
    features: ['F2.5'],
    name: 'Commented % \\usepackage{minted} does not trigger needsShellEscape or inject -shell-escape',
    run: async () => {
      const commentedDoc = '\\documentclass{article}\n% \\usepackage{minted}\n% \\tikzexternalize\n\\begin{document}\nPlain text.\n\\end{document}\n';
      const detected = detectSpecialPackages(commentedDoc);
      assert.deepEqual(detected.shellEscape, [], 'commented minted/tikzexternalize must not trigger detectSpecialPackages');

      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': commentedDoc },
        settingsPatch: { 'build.engine': 'xelatex', 'build.shellEscape': 'ask' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `commented minted build failed: ${res.transcriptTail}`);
        assert.ok(!res.needsShellEscape, 'commented minted must not set needsShellEscape');
        const calls = findInvocations(toolchain.readTrace(), 'xelatex');
        for (const c of calls) {
          assert.ok(!c.argv.includes('-shell-escape'), 'commented minted must not inject -shell-escape');
        }
      });
    }
  },
  {
    id: 'F2.5-T2-04',
    feature: 'F2.5',
    features: ['F2.5'],
    name: 'Deduplication: extraArgs="-shell-escape" with shellEscape="always" passes -shell-escape exactly once',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{minted}\n\\begin{document}\nCode.\n\\end{document}\n'
        },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.shellEscape': 'always',
          'build.extraArgs': '-shell-escape'
        }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `dedup build failed: ${res.transcriptTail}`);
        const calls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls.length >= 1);
        assert.equal(
          calls[0].argv.filter((a) => a === '-shell-escape').length,
          1,
          `-shell-escape must appear exactly once; argv=${JSON.stringify(calls[0].argv)}`
        );
        assertArgBeforeDoc(calls[0], '-shell-escape', 'F2.5-T2-04');
      });
    }
  },
  {
    id: 'F2.5-T2-05',
    feature: 'F2.5',
    features: ['F2.5'],
    name: 'Safe clean(false) and clean(true) in inplace mode preserve .tex/.bib/.sty/.png sources',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': SIMPLE_DOC,
          'refs.bib': SAMPLE_BIB,
          'custom.sty': '\\ProvidesPackage{custom}\n',
          'fig.png': Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
        },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.outputMode': 'inplace' }
      }, async ({ compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `inplace build failed: ${res.transcriptTail}`);
        assert.ok(fs.existsSync(path.join(projectDir, 'main.aux')), 'precondition: main.aux exists in root');
        assert.ok(fs.existsSync(path.join(projectDir, 'main.pdf')), 'precondition: main.pdf exists in root');

        const c1 = compiler.clean(false);
        assert.equal(c1.ok, true, `clean(false) in inplace mode failed: ${JSON.stringify(c1)}`);
        assert.equal(fs.existsSync(path.join(projectDir, 'main.aux')), false, 'clean(false) must remove main.aux');
        assert.equal(fs.existsSync(path.join(projectDir, 'main.log')), false, 'clean(false) must remove main.log');
        assert.equal(fs.existsSync(path.join(projectDir, 'main.pdf')), true, 'clean(false) must preserve main.pdf');
        for (const keep of ['main.tex', 'refs.bib', 'custom.sty', 'fig.png']) {
          assert.equal(fs.existsSync(path.join(projectDir, keep)), true, `clean(false) must preserve ${keep}`);
        }

        const c2 = compiler.clean(true);
        assert.equal(c2.ok, true, `clean(true) in inplace mode failed: ${JSON.stringify(c2)}`);
        assert.equal(fs.existsSync(path.join(projectDir, 'main.pdf')), false, 'clean(true) must remove main.pdf');
        for (const keep of ['main.tex', 'refs.bib', 'custom.sty', 'fig.png']) {
          assert.equal(fs.existsSync(path.join(projectDir, keep)), true, `clean(true) must preserve ${keep}`);
        }
      });
    }
  },

  // =========================================================================
  // F2.6 — Non-ASCII / Space Path Fallback (Boundary / Edge / Negative)
  // =========================================================================
  {
    id: 'F2.6-T2-01',
    feature: 'F2.6',
    features: ['F2.6'],
    name: 'Invariant: ordinary TeX error (! Undefined control sequence.) in non-ASCII project MUST NOT switch cache',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        projectSubdir: '中文项目_普通错误',
        config: { ordinaryError: true },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, false, 'ordinary error must fail');
        assert.equal(res.cacheFallback, false, 'ordinary TeX error must NOT switch to ASCII fallback cache');
        assert.equal(
          path.resolve(compiler.cacheDir()),
          path.resolve(path.join(projectDir, '.latex_cache')),
          'cacheDir() must remain inside original project .latex_cache'
        );
      });
    }
  },
  {
    id: 'F2.6-T2-02',
    feature: 'F2.6',
    features: ['F2.6'],
    name: 'Persistent putenv error even inside ASCII cache retries at most once (no infinite loop)',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        projectSubdir: '中文项目_持续错误',
        config: { alwaysPutenvError: true },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, false, 'persistent putenv error must fail');
        const calls = findInvocations(toolchain.readTrace(), 'xelatex');
        assert.ok(calls.length <= 2, `expected at most 2 attempts (initial + 1 ASCII retry), got ${calls.length}`);
      });
    }
  },
  {
    id: 'F2.6-T2-03',
    feature: 'F2.6',
    features: ['F2.6'],
    name: 'latexmk non-ASCII -outdir failure switches to ASCII cache, rewrites -outdir, and succeeds',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        projectSubdir: '中文_latexmk',
        config: { nonAsciiErrorMode: 'latexmk-unicode' },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'latexmk' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `latexmk non-ASCII fallback failed: ${res.transcriptTail}`);
        assert.equal(res.cacheFallback, true, 'expected cacheFallback=true');
        const calls = findInvocations(toolchain.readTrace(), 'latexmk');
        assert.ok(calls.length >= 2, `expected initial failure + ASCII retry, got ${calls.length}`);
        const okCall = calls.find((c) => c.exitCode === 0);
        assert.ok(okCall && !/[^\x20-\x7e]/.test(okCall.outDir), `retried latexmk outDir must be ASCII: ${okCall?.outDir}`);
        assertValidPdf(res.pdf, 'F2.6-T2-03 PDF');
      });
    }
  },
  {
    id: 'F2.6-T2-04',
    feature: 'F2.6',
    features: ['F2.6'],
    name: 'dvips non-ASCII path failure triggers ASCII cache fallback and produces valid PDF',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        projectSubdir: '中文_dvi',
        config: { dvipsNonAsciiError: true },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'latex-dvips', 'build.recipe': 'auto' }
      }, async ({ compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `dvips non-ASCII fallback failed: ${res.transcriptTail}`);
        assert.equal(res.cacheFallback, true, 'expected cacheFallback=true after dvips non-ASCII error');
        assert.ok(!/[^\x20-\x7e]/.test(res.cacheDirectory), `expected ASCII cacheDirectory, got ${res.cacheDirectory}`);
        assertValidPdf(res.pdf, 'F2.6-T2-04 PDF');
      });
    }
  },
  {
    id: 'F2.6-T2-05',
    feature: 'F2.6',
    features: ['F2.6'],
    name: 'Cancelled build during pass 1 on non-ASCII path does NOT retry or switch cache',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        projectSubdir: '中文_取消测试',
        config: { sleepMs: 600 },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ toolchain, compiler }) => {
        const stopTimer = setTimeout(() => { compiler.stop(); }, 150);
        let res;
        try {
          res = await compiler.build();
        } finally {
          clearTimeout(stopTimer);
        }
        assert.equal(res.cancelled, true, `expected cancelled=true, got ${JSON.stringify({ ok: res.ok, cancelled: res.cancelled })}`);
        assert.ok(!res.cacheFallback, 'cancelled build must not trigger cacheFallback');
        const calls = findInvocations(toolchain.readTrace(), 'xelatex');
        assert.ok(calls.length <= 1, `cancelled build must not retry; got ${calls.length} calls`);
      });
    }
  },

  // =========================================================================
  // F2.7 — Bibliography (Boundary / Edge / Negative)
  // =========================================================================
  {
    id: 'F2.7-T2-01',
    feature: 'F2.7',
    features: ['F2.7'],
    name: 'BibTeX exit code 1 (warnings only, valid .bbl written) continues to post-bib passes and succeeds',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { bibtexExitCode: 1 },
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nCite \\cite{k1}.\n\\bibliography{refs}\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `BibTeX exit 1 (warnings only) must NOT fail build; got ${JSON.stringify({ ok: res.ok, code: res.code, failedStep: res.failedStep })}`);
        const trace = toolchain.readTrace();
        const bibCall = findInvocations(trace, 'bibtex')[0];
        assert.ok(bibCall && bibCall.exitCode === 1, 'precondition: bibtex exited 1');
        const postTex = findInvocations(trace, 'xelatex').filter((e) => e.seq > bibCall.seq);
        assert.ok(postTex.length >= 1, 'expected post-bib LaTeX pass after BibTeX exit 1');
        assertValidPdf(res.pdf, 'F2.7-T2-01 PDF');
      });
    }
  },
  {
    id: 'F2.7-T2-02',
    feature: 'F2.7',
    features: ['F2.7'],
    name: 'BibTeX exit 2 benign (no citations, .bbl written) succeeds, whereas fatal BibTeX error (no .bbl) surfaces failure',
    run: async () => {
      // Case A: benign exit 2 (valid .bbl written)
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { bibtexExitCode: 2, bibtexFatal: false },
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nText.\n\\bibliography{refs}\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'auto' }
      }, async ({ compiler }) => {
        const resA = await compiler.build();
        assert.equal(resA.ok, true, `benign BibTeX exit 2 with .bbl should succeed; got ${JSON.stringify({ ok: resA.ok, failedStep: resA.failedStep })}`);
      });

      // Case B: fatal BibTeX exit 2 (no .bbl written, missing database)
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { bibtexExitCode: 2, bibtexFatal: true, bibtexMessage: "I couldn't open database file missing.bib" },
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nCite \\cite{k1}.\n\\bibliography{refs}\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'auto' }
      }, async ({ compiler }) => {
        const resB = await compiler.build();
        const combined = `${resB.transcriptTail || ''} ${resB.failedStep?.detail || ''} ${(resB.problems || []).map((p) => p.message).join(' ')}`;
        assert.match(combined, /missing\.bib|bibtex|database/i, `fatal BibTeX error must be surfaced in diagnostics; got ${JSON.stringify(combined)}`);
        assert.ok(
          resB.ok === false || (resB.problems || []).some((p) => /bibtex|missing\.bib|database/i.test(`${p.message} ${p.detail || ''}`)),
          'fatal BibTeX failure must either fail build or report explicit BibTeX problem'
        );
      });
    }
  },
  {
    id: 'F2.7-T2-03',
    feature: 'F2.7',
    features: ['F2.7'],
    name: 'Stale leftover .bcf from an older build is ignored when project now uses BibTeX',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nCite \\cite{k1}.\n\\bibliography{refs}\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'auto' }
      }, async ({ toolchain, compiler, projectDir }) => {
        const cache = path.join(projectDir, '.latex_cache');
        await fsp.mkdir(cache, { recursive: true });
        const staleBcf = path.join(cache, 'main.bcf');
        await fsp.writeFile(staleBcf, '<bcf:controlfile/>\n', 'utf8');
        const past = new Date(Date.now() - 60000);
        await fsp.utimes(staleBcf, past, past);

        const res = await compiler.build();
        assert.equal(res.ok, true, `build with stale .bcf failed: ${res.transcriptTail}`);
        const trace = toolchain.readTrace();
        assert.equal(findInvocations(trace, 'biber').length, 0, 'stale .bcf must NOT trigger biber');
        assert.ok(findInvocations(trace, 'bibtex').length >= 1, 'must invoke bibtex when .bcf is stale');
      });
    }
  },
  {
    id: 'F2.7-T2-04',
    feature: 'F2.7',
    features: ['F2.7'],
    name: 'Invariant: Biber exit 255 fails with code=255, transcriptTail diagnostic, cwd=rootDir, and cache in args',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-no-latexmk',
        config: {
          biberExitCode: 255,
          biberStderr: 'extracting arm64 binary with lipo failed'
        },
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{biblatex}\n\\addbibresource{refs.bib}\n\\begin{document}\nCite \\cite{k1}.\n\\printbibliography\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB,
          'latexmkrc': '$biber = "biber %O %S";\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.bibliography': 'auto' }
      }, async ({ toolchain, compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, false, 'biber exit 255 must fail build');
        assert.equal(res.code, 255, `expected code=255, got ${res.code}`);
        assert.match(
          res.transcriptTail || '',
          /Biber.*255[\s\S]*lipo failed[\s\S]*latexmkrc/i,
          `expected transcriptTail with Biber 255 + lipo failed + latexmkrc; got ${JSON.stringify(res.transcriptTail)}`
        );
        const biberCalls = findInvocations(toolchain.readTrace(), 'biber');
        assert.ok(biberCalls.length >= 1, 'expected biber invocation');
        assert.equal(path.resolve(biberCalls[0].cwd), path.resolve(projectDir), 'biber cwd must be project rootDir');
        const expectedCache = path.join(projectDir, '.latex_cache');
        assert.ok(
          biberCalls[0].argv.some((a) => a.includes(expectedCache)),
          `biber argv must reference cache dir ${expectedCache}; argv=${JSON.stringify(biberCalls[0].argv)}`
        );
      });
    }
  },
  {
    id: 'F2.7-T2-05',
    feature: 'F2.7',
    features: ['F2.7'],
    name: 'Store migration migrations.bibAuto235 migrates legacy default "biber" -> "auto" once and preserves explicit user choices',
    run: async () => {
      await withTempDir('texora-e2e-bibmig-', async (dir) => {
        const ud1 = path.join(dir, 'ud1');
        await fsp.mkdir(ud1, { recursive: true });
        await fsp.writeFile(
          path.join(ud1, 'settings.json'),
          JSON.stringify({ build: { bibliography: 'biber' } }, null, 2),
          'utf8'
        );
        const s1 = new Store(ud1);
        assert.equal(s1.get('build.bibliography'), 'auto', 'legacy default biber must migrate to auto');
        assert.equal(s1.get('migrations.bibAuto235'), true, 'migrations.bibAuto235 flag must be set');

        // Explicit user switch back to 'biber' after migration must persist
        s1.set('build.bibliography', 'biber');
        const s1Reload = new Store(ud1);
        assert.equal(s1Reload.get('build.bibliography'), 'biber', 'explicit post-migration biber choice must not be re-migrated');

        // Pre-existing explicit 'bibtex' without migration flag must be preserved
        const ud2 = path.join(dir, 'ud2');
        await fsp.mkdir(ud2, { recursive: true });
        await fsp.writeFile(
          path.join(ud2, 'settings.json'),
          JSON.stringify({ build: { bibliography: 'bibtex' } }, null, 2),
          'utf8'
        );
        const s2 = new Store(ud2);
        assert.equal(s2.get('build.bibliography'), 'bibtex', 'explicit bibtex choice must never be overwritten');
      });
    }
  },

  // =========================================================================
  // F2.8 — .latexmkrc Without Perl & Respecting .latexmkrc (Boundary / Edge / Negative)
  // =========================================================================
  {
    id: 'F2.8-T2-01',
    feature: 'F2.8',
    features: ['F2.8'],
    name: 'Background/live build with unapproved .latexmkrc returns needsProjectBuild=true with 0 tool runs; editing .latexmkrc revokes approval',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': '$biber = "biber %O %S";\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler, projectDir }) => {
        const bg1 = await compiler.build({ background: true });
        assert.equal(bg1.ok, false);
        assert.equal(bg1.needsProjectBuild, true, 'unapproved .latexmkrc must require explicit project build');
        assert.equal(toolchain.readTrace().length, 0, 'unapproved .latexmkrc must not execute any tool');

        // Foreground build approves .latexmkrc SHA-256
        const fg = await compiler.build();
        assert.equal(fg.ok, true, `foreground approval build failed: ${fg.transcriptTail}`);
        assert.ok(findInvocations(toolchain.readTrace(), 'latexmk').length >= 1);

        // Live build now allowed
        toolchain.clearTrace();
        const live = await compiler.build({ live: true });
        assert.equal(live.ok, true, `approved live build failed: ${live.transcriptTail}`);

        // Modify .latexmkrc -> approval invalidated
        await fsp.writeFile(path.join(projectDir, '.latexmkrc'), '$biber = "biber %O %S";\n# modified\n', 'utf8');
        toolchain.clearTrace();
        const bg2 = await compiler.build({ background: true });
        assert.equal(bg2.ok, false);
        assert.equal(bg2.needsProjectBuild, true, 'modifying .latexmkrc must invalidate prior approval');
        assert.equal(toolchain.readTrace().length, 0, 'modified unapproved .latexmkrc must not execute any tool');
      });
    }
  },
  {
    id: 'F2.8-T2-02',
    feature: 'F2.8',
    features: ['F2.8'],
    name: 'Explicit build.engine = "latexmk" when latexmk binary is absent fails with clear message',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-no-latexmk',
        isolatePath: true,
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'latexmk', 'build.recipe': 'auto' }
      }, async ({ compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, false, 'explicit latexmk must fail when latexmk binary is missing');
        const msg = `${res.transcriptTail || ''} ${(res.problems || []).map((p) => p.message).join(' ')}`;
        assert.match(msg, /latexmk/i, `expected error mentioning latexmk; got ${JSON.stringify(msg)}`);
      });
    }
  },
  {
    id: 'F2.8-T2-03',
    feature: 'F2.8',
    features: ['F2.8'],
    name: '.latexmkrc with path-traversal $out_dir = "../outside_rc" never allows clean() to delete files outside project',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': '$out_dir = "../outside_rc";\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto' }
      }, async ({ compiler, ws }) => {
        const outsideDir = path.join(ws.baseDir, 'outside_rc');
        await fsp.mkdir(outsideDir, { recursive: true });
        const sentinel = path.join(outsideDir, 'precious.aux');
        await fsp.writeFile(sentinel, 'do not delete', 'utf8');

        await compiler.build();
        try {
          compiler.clean(true);
        } catch {
          // Rejecting unsafe clean is also safe
        }
        assert.equal(fs.existsSync(sentinel), true, 'clean() MUST NEVER delete files in ../outside_rc outside project root');
      });
    }
  },
  {
    id: 'F2.8-T2-04',
    feature: 'F2.8',
    features: ['F2.8'],
    name: 'ignoreProjectRc: true bypasses .latexmkrc completely even when latexmk and Perl are installed',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': '$pdf_mode = 3;\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.recipe': 'auto' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build({ ignoreProjectRc: true, engine: 'pdflatex' });
        assert.equal(res.ok, true, `ignoreProjectRc build failed: ${res.transcriptTail}`);
        const trace = toolchain.readTrace();
        assert.equal(findInvocations(trace, 'latexmk').length, 0, 'ignoreProjectRc=true must NEVER invoke latexmk');
        assert.ok(findInvocations(trace, 'pdflatex').length >= 1, 'ignoreProjectRc=true must invoke pdflatex directly');
      });
    }
  },
  {
    id: 'F2.8-T2-05',
    feature: 'F2.8',
    features: ['F2.8'],
    name: 'Explicit build.recipe = "pdflatex" ignores .latexmkrc on background build without needsProjectBuild',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': '$pdf_mode = 3;\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'pdflatex' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build({ background: true });
        assert.equal(res.ok, true, `explicit recipe=pdflatex background build failed: ${res.transcriptTail}`);
        assert.ok(!res.needsProjectBuild, 'explicit recipe=pdflatex must not prompt needsProjectBuild');
        const trace = toolchain.readTrace();
        assert.equal(findInvocations(trace, 'latexmk').length, 0, 'explicit recipe=pdflatex must not run latexmk');
        assert.ok(findInvocations(trace, 'pdflatex').length >= 1, 'explicit recipe=pdflatex must run pdflatex');
      });
    }
  },

  // =========================================================================
  // F2.9 — makeindex / makeglossaries & Uncapped maxRuns (Boundary / Edge / Negative)
  // =========================================================================
  {
    id: 'F2.9-T2-01',
    feature: 'F2.9',
    features: ['F2.9'],
    name: 'build.maxRuns = 99 with non-converging document is clamped safely at <= 8 passes',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { convergeAfterPass: 999 },
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nSee \\ref{a}.\n\\section{A}\\label{a}\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.maxRuns': 99 }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        const passes = findInvocations(toolchain.readTrace(), 'xelatex');
        assert.ok(passes.length >= 4 && passes.length <= 8, `expected pass count clamped in [4, 8], got ${passes.length}`);
        assert.equal(res.ok, true, `clamped build should still finish cleanly with valid PDF; got ${res.transcriptTail}`);
      });
    }
  },
  {
    id: 'F2.9-T2-02',
    feature: 'F2.9',
    features: ['F2.9'],
    name: 'build.maxRuns = 1 runs strictly 1 TeX pass even when document has \\ref and \\cite',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { convergeAfterPass: 5 },
        files: {
          'main.tex': '\\documentclass{article}\n\\begin{document}\nSee \\ref{a} and \\cite{k1}.\n\\section{A}\\label{a}\n\\bibliography{refs}\n\\end{document}\n',
          'refs.bib': SAMPLE_BIB
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.maxRuns': 1 }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        const passes = findInvocations(toolchain.readTrace(), 'xelatex');
        assert.equal(passes.length, 1, `build.maxRuns=1 must run exactly 1 TeX pass, got ${passes.length}`);
        assert.equal(res.ok, true, `1-pass build failed: ${res.transcriptTail}`);
      });
    }
  },
  {
    id: 'F2.9-T2-03',
    feature: 'F2.9',
    features: ['F2.9'],
    name: 'Missing makeindex binary on \\makeindex document degrades gracefully without crashing build',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        toolchainOpts: { exclude: ['makeindex'] },
        isolatePath: true,
        files: {
          'main.tex': '\\documentclass{article}\n\\makeindex\n\\begin{document}\nHi\\index{foo}.\n\\printindex\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `missing makeindex should degrade gracefully and still produce PDF; got ${res.transcriptTail}`);
        assert.equal(findInvocations(toolchain.readTrace(), 'makeindex').length, 0);
        assertValidPdf(res.pdf, 'F2.9-T2-03 PDF');
      });
    }
  },
  {
    id: 'F2.9-T2-04',
    feature: 'F2.9',
    features: ['F2.9'],
    name: 'Empty 0-byte or stale .idx file for plain document does NOT wastefully invoke makeindex',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ toolchain, compiler, projectDir }) => {
        const cache = path.join(projectDir, '.latex_cache');
        await fsp.mkdir(cache, { recursive: true });
        const emptyIdx = path.join(cache, 'main.idx');
        await fsp.writeFile(emptyIdx, '', 'utf8');
        const past = new Date(Date.now() - 60000);
        await fsp.utimes(emptyIdx, past, past);

        const res = await compiler.build();
        assert.equal(res.ok, true, `plain build failed: ${res.transcriptTail}`);
        assert.equal(findInvocations(toolchain.readTrace(), 'makeindex').length, 0, 'empty/stale .idx must not invoke makeindex');
      });
    }
  },
  {
    id: 'F2.9-T2-05',
    feature: 'F2.9',
    features: ['F2.9'],
    name: 'Fresh Store defaults build.maxRuns to 5 (uncapped from legacy 3)',
    run: async () => {
      await withTempDir('texora-e2e-maxruns-', async (dir) => {
        const store = new Store(dir);
        assert.equal(store.get('build.maxRuns'), 5, `expected default build.maxRuns=5, got ${store.get('build.maxRuns')}`);
      });
    }
  },

  // =========================================================================
  // F2.10 — Build Success Judgment, partialOk, & parseLatexLog (Boundary / Edge / Negative)
  // =========================================================================
  {
    id: 'F2.10-T2-01',
    feature: 'F2.10',
    features: ['F2.10'],
    name: 'Fatal error with no PDF written returns ok=false, partialOk falsy, empty pdf, errorCount>=1',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { fatalNoPdf: true },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, false);
        assert.ok(!res.partialOk, 'fatal error with no PDF must not set partialOk');
        assert.equal(res.pdf || '', '', 'pdf must be empty when no PDF written');
        assert.ok(res.errorCount >= 1, `expected errorCount >= 1, got ${res.errorCount}`);
      });
    }
  },
  {
    id: 'F2.10-T2-02',
    feature: 'F2.10',
    features: ['F2.10'],
    name: 'Fatal error leaving a STALE PDF from an earlier build MUST NOT be treated as ok or partialOk',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ toolchain, compiler }) => {
        const res1 = await compiler.build();
        assert.equal(res1.ok, true, `initial clean build failed: ${res1.transcriptTail}`);
        assertValidPdf(res1.pdf, 'F2.10-T2-02 initial PDF');

        // Backdate existing PDF by 60 seconds so it is strictly stale
        const past = new Date(Date.now() - 60000);
        await fsp.utimes(res1.pdf, past, past);

        toolchain.updateConfig({ fatalNoPdf: true });
        const res2 = await compiler.build();
        assert.equal(res2.ok, false, 'stale PDF must not make fatal build ok=true');
        assert.ok(!res2.partialOk, 'stale PDF must NEVER be treated as partialOk');
        assert.equal(res2.pdf || '', '', 'stale PDF path must not be returned as fresh build output');
      });
    }
  },
  {
    id: 'F2.10-T2-03',
    feature: 'F2.10',
    features: ['F2.10'],
    name: '0-byte PDF and corrupted non-%PDF- header file MUST NOT be treated as ok or partialOk',
    run: async () => {
      // Subcase A: 0-byte PDF
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { zeroBytePdf: true, exitCode: 1 },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ compiler }) => {
        const resA = await compiler.build();
        assert.equal(resA.ok, false, '0-byte PDF must fail');
        assert.ok(!resA.partialOk, '0-byte PDF must NOT set partialOk');
      });

      // Subcase B: corrupt non-%PDF- payload
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { corruptPdf: true, exitCode: 1 },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ compiler }) => {
        const resB = await compiler.build();
        assert.equal(resB.ok, false, 'corrupt PDF must fail');
        assert.ok(!resB.partialOk, 'corrupt non-%PDF- file must NOT set partialOk');
      });
    }
  },
  {
    id: 'F2.10-T2-04',
    feature: 'F2.10',
    features: ['F2.10'],
    name: 'Clean build (exit 0 + valid fresh PDF) with warnings only (incl. -file-line-error warnings) returns ok=true and errorCount=0',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: {
          customLogLines: [
            'LaTeX Warning: Citation `foo\' on page 1 undefined on input line 8.',
            'Overfull \\hbox (11.2pt too wide) in paragraph at lines 15--18',
            './main.tex:22: Package hyperref Warning: Token not allowed in a PDF string.'
          ]
        },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex' }
      }, async ({ compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `warnings-only build must return ok=true; got ${JSON.stringify({ ok: res.ok, errorCount: res.errorCount, problems: res.problems })}`);
        assert.equal(res.errorCount, 0, `expected errorCount=0, got ${res.errorCount} (${JSON.stringify(res.problems)})`);
        assert.ok(res.warningCount >= 2, `expected warningCount >= 2, got ${res.warningCount}`);
        assertValidPdf(res.pdf, 'F2.10-T2-04 PDF');
      });
    }
  },
  {
    id: 'F2.10-T2-05',
    feature: 'F2.10',
    features: ['F2.10'],
    name: 'Timed-out build MUST NEVER be treated as ok or partialOk even if partial PDF was written before timeout',
    timeoutMs: 35000,
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { sleepMs: 22500, writePdfBeforeSleep: true },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.timeout': 1,
          'build.maxRuns': 1
        }
      }, async ({ compiler }) => {
        const res = await compiler.build({ fastIncremental: true });
        assert.equal(res.ok, false, 'timed-out build must return ok=false');
        assert.equal(res.timedOut, true, 'timed-out build must report timedOut=true');
        assert.ok(!res.partialOk, 'timed-out build must NEVER return partialOk=true');
      });
    }
  },

  // =========================================================================
  // F2.15 — extraArgs Ordering & Console Log Lock Contention (Boundary / Edge / Negative)
  // =========================================================================
  {
    id: 'F2.15-T2-01',
    feature: 'F2.15',
    features: ['F2.15'],
    name: 'Quoted extraArgs with spaces are parsed by splitArgs and placed before docArg',
    run: async () => {
      assert.deepEqual(
        splitArgs('-etex "-jobname=my paper" \'--extra=val 2\''),
        ['-etex', '-jobname=my paper', '--extra=val 2']
      );

      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.extraArgs': '-etex "--comment=hello world"'
        }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `quoted extraArgs build failed: ${res.transcriptTail}`);
        const calls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls.length >= 1);
        assertArgBeforeDoc(calls[0], '-etex', 'F2.15-T2-01 -etex');
        assertArgBeforeDoc(calls[0], '--comment=hello world', 'F2.15-T2-01 quoted arg');
      });
    }
  },
  {
    id: 'F2.15-T2-02',
    feature: 'F2.15',
    features: ['F2.15'],
    name: 'User extraArgs "-interaction=batchmode" precedes docArg and cleanly overrides default -interaction=nonstopmode',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.extraArgs': '-interaction=batchmode'
        }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `interaction override build failed: ${res.transcriptTail}`);
        const calls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls.length >= 1);
        assertArgBeforeDoc(calls[0], '-interaction=batchmode', 'F2.15-T2-02');
        const interactionArgs = calls[0].argv.filter((a) => /^-interaction=/.test(a));
        assert.equal(
          interactionArgs[interactionArgs.length - 1],
          '-interaction=batchmode',
          `effective -interaction flag must be batchmode; got ${JSON.stringify(interactionArgs)}`
        );
      });
    }
  },
  {
    id: 'F2.15-T2-03',
    feature: 'F2.15',
    features: ['F2.15'],
    name: 'Whitespace-only build.extraArgs produces zero empty-string args in argv',
    run: async () => {
      assert.deepEqual(splitArgs('   \t  \n  '), []);
      await withCompilerScenario({
        preset: 'texlive-full',
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.extraArgs': '   \t  '
        }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `whitespace extraArgs build failed: ${res.transcriptTail}`);
        const calls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls.length >= 1);
        assert.ok(!calls[0].argv.includes(''), `argv must not contain empty string: ${JSON.stringify(calls[0].argv)}`);
      });
    }
  },
  {
    id: 'F2.15-T2-04',
    feature: 'F2.15',
    features: ['F2.15'],
    name: 'Failed build and cancelled build still clean up per-step temp console log files',
    run: async () => {
      // Subcase A: failed build
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { fatalNoPdf: true },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ compiler, projectDir }) => {
        const res = await compiler.build();
        assert.equal(res.ok, false);
        assertNoTempConsoleLogs(res.cacheDirectory || path.join(projectDir, '.latex_cache'), 'F2.15-T2-04 failed build');
      });

      // Subcase B: cancelled build
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { sleepMs: 600 },
        files: { 'main.tex': SIMPLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ compiler, projectDir }) => {
        const timer = setTimeout(() => { compiler.stop(); }, 150);
        try {
          await compiler.build();
        } finally {
          clearTimeout(timer);
        }
        assertNoTempConsoleLogs(path.join(projectDir, '.latex_cache'), 'F2.15-T2-04 cancelled build');
      });
    }
  },
  {
    id: 'F2.15-T2-05',
    feature: 'F2.15',
    features: ['F2.15'],
    name: 'extraArgs="-shell-escape" with shellEscape="never" actually enables minted because flag precedes docArg under strictArgOrder',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: { strictArgOrder: true },
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{minted}\n\\begin{document}\nCode.\n\\end{document}\n'
        },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.shellEscape': 'never',
          'build.extraArgs': '-shell-escape'
        }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `extraArgs=-shell-escape must precede main.tex so strict TeX honors it; got ${res.transcriptTail}`);
        const calls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(calls.length >= 1);
        assertArgBeforeDoc(calls[0], '-shell-escape', 'F2.15-T2-05');
      });
    }
  },

  // =========================================================================
  // F2.16 — Preamble .fmt Precompilation Hardening (Boundary / Edge / Negative)
  // =========================================================================
  {
    id: 'F2.16-T2-01',
    feature: 'F2.16',
    features: ['F2.16'],
    name: 'Concurrent build while background -ini is still warming does NOT load in-flight .fmt, then loads it once ready',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        precompile: true,
        config: { iniDelayMs: 600 },
        settleBgMs: 700,
        files: { 'main.tex': PREAMBLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ toolchain, compiler }) => {
        const res1 = await compiler.build();
        assert.equal(res1.ok, true, `build 1 failed: ${res1.transcriptTail}`);
        const cache = res1.cacheDirectory;

        // Wait until background -ini has started and created its in-flight partial/temp .fmt
        // so Build 2 deterministically overlaps the in-flight -ini sleep (unpatched compiler.js FAILS).
        await waitForCondition(
          () => listAnyFmtFiles(cache).length > 0,
          { timeoutMs: 4000, intervalMs: 20, label: 'in-flight partial .fmt written by background -ini' }
        );

        const beforeBuild2Seq = toolchain.readTrace().reduce((m, e) => Math.max(m, e.seq || 0), 0);
        const res2 = await compiler.build();
        assert.equal(res2.ok, true, `concurrent build 2 must succeed cleanly: ${res2.transcriptTail}`);
        const build2RegularCalls = findInvocations(toolchain.readTrace(), 'pdflatex')
          .filter((e) => (e.seq || 0) > beforeBuild2Seq && !e.argv.includes('-ini'));
        assert.ok(build2RegularCalls.length >= 1, 'expected regular pdflatex call during build 2');
        assert.ok(
          !build2RegularCalls.some((c) => c.argv.some((a) => a.startsWith('-fmt='))),
          `build 2 must NOT attempt to load in-flight .fmt while warming; argv=${JSON.stringify(build2RegularCalls[0].argv)}`
        );

        // Wait for background -ini to exit cleanly AND atomically place the final (non-temp) .fmt
        await waitForCondition(
          () =>
            findInvocations(toolchain.readTrace(), 'pdflatex').some((e) => e.argv.includes('-ini') && e.exitCode === 0) &&
            listFmtFiles(cache).some((f) => /^texora-fmt-pdflatex-[0-9a-f]+\.fmt$/i.test(f)),
          { timeoutMs: 5000, intervalMs: 30, label: 'background -ini completion after concurrent build' }
        );
        await sleep(80);

        // Build 3 (now that warming finished) SHOULD load -fmt=
        toolchain.clearTrace();
        const res3 = await compiler.build();
        assert.equal(res3.ok, true, `build 3 failed: ${res3.transcriptTail}`);
        const build3RegularCalls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => !e.argv.includes('-ini'));
        assert.ok(
          build3RegularCalls.some((c) => c.argv.some((a) => a.startsWith('-fmt=texora-fmt-pdflatex-'))),
          `build 3 after warming finished should load -fmt=; argv=${JSON.stringify(build3RegularCalls[0]?.argv)}`
        );
      });
    }
  },
  {
    id: 'F2.16-T2-02',
    feature: 'F2.16',
    features: ['F2.16'],
    name: 'build.precompilePreamble = false never invokes -ini or -fmt= across repeated builds',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        precompile: false,
        files: { 'main.tex': PREAMBLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.precompilePreamble': false }
      }, async ({ toolchain, compiler }) => {
        const res1 = await compiler.build();
        const res2 = await compiler.build();
        assert.equal(res1.ok, true);
        assert.equal(res2.ok, true);
        await sleep(120);
        const trace = toolchain.readTrace();
        assert.equal(findInvocations(trace, 'pdflatex').filter((e) => e.argv.includes('-ini')).length, 0, 'precompilePreamble=false must never spawn -ini');
        assert.equal(findInvocations(trace, 'pdflatex').filter((e) => e.argv.some((a) => a.startsWith('-fmt='))).length, 0, 'precompilePreamble=false must never pass -fmt=');
      });
    }
  },
  {
    id: 'F2.16-T2-03',
    feature: 'F2.16',
    features: ['F2.16'],
    name: 'MiKTeX distro (pdflatex) and XeLaTeX/LuaLaTeX (TeX Live) skip .fmt precompilation completely',
    run: async () => {
      // Subcase A: MiKTeX + pdflatex
      await withCompilerScenario({
        preset: 'miktex-full',
        precompile: true,
        files: { 'main.tex': PREAMBLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.precompilePreamble': true }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `MiKTeX pdflatex failed: ${res.transcriptTail}`);
        await sleep(150);
        assert.equal(
          findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => e.argv.includes('-ini')).length,
          0,
          'MiKTeX must skip -ini .fmt precompilation'
        );
      });

      // Subcase B: TeX Live + xelatex and lualatex
      await withCompilerScenario({
        preset: 'texlive-full',
        precompile: true,
        files: { 'main.tex': PREAMBLE_DOC },
        settingsPatch: { 'build.engine': 'xelatex', 'build.precompilePreamble': true }
      }, async ({ toolchain, compiler }) => {
        const resXe = await compiler.build({ engine: 'xelatex' });
        const resLua = await compiler.build({ engine: 'lualatex' });
        assert.equal(resXe.ok, true);
        assert.equal(resLua.ok, true);
        await sleep(150);
        const iniCalls = toolchain.readTrace().filter((e) => Array.isArray(e.argv) && e.argv.includes('-ini'));
        assert.equal(iniCalls.length, 0, 'xelatex and lualatex must never invoke -ini');
      });
    }
  },
  {
    id: 'F2.16-T2-04',
    feature: 'F2.16',
    features: ['F2.16'],
    name: 'extractPrecompilablePreamble rejects minted, \\write18, \\dump, bare class, and leading \\RequirePackage; minted build never spawns -ini',
    run: async () => {
      assert.equal(extractPrecompilablePreamble('\\documentclass{article}\n\\usepackage{minted}\n\\begin{document}Hi\\end{document}'), null);
      assert.equal(extractPrecompilablePreamble('\\documentclass{article}\n\\usepackage{amsmath}\n\\write18{echo hi}\n\\begin{document}Hi\\end{document}'), null);
      assert.equal(extractPrecompilablePreamble('\\documentclass{article}\n\\usepackage{amsmath}\n\\dump\n\\begin{document}Hi\\end{document}'), null);
      assert.equal(extractPrecompilablePreamble('\\documentclass{article}\n\\begin{document}Hi\\end{document}'), null);
      assert.equal(extractPrecompilablePreamble('\\RequirePackage{fix-cm}\n\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}Hi\\end{document}'), null);
      assert.ok(extractPrecompilablePreamble(PREAMBLE_DOC), 'valid preamble with \\usepackage{amsmath} must be accepted');

      await withCompilerScenario({
        preset: 'texlive-full',
        precompile: true,
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{minted}\n\\begin{document}\nCode.\n\\end{document}\n'
        },
        settingsPatch: {
          'build.engine': 'pdflatex',
          'build.shellEscape': 'always',
          'build.precompilePreamble': true
        }
      }, async ({ toolchain, compiler }) => {
        const res = await compiler.build();
        assert.equal(res.ok, true, `minted build failed: ${res.transcriptTail}`);
        await sleep(150);
        const iniCalls = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => e.argv.includes('-ini'));
        assert.equal(iniCalls.length, 0, 'minted project must never spawn -ini');
      });
    }
  },
  {
    id: 'F2.16-T2-05',
    feature: 'F2.16',
    features: ['F2.16'],
    name: 'Failed background -ini cleans up temp/corrupt .fmt files and blacklists the hash on subsequent builds',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        precompile: true,
        config: { iniFail: true },
        settleBgMs: 150,
        files: { 'main.tex': PREAMBLE_DOC },
        settingsPatch: { 'build.engine': 'pdflatex' }
      }, async ({ toolchain, compiler }) => {
        const res1 = await compiler.build();
        assert.equal(res1.ok, true, `build 1 failed: ${res1.transcriptTail}`);
        const cache = res1.cacheDirectory;
        await waitForCondition(
          () => findInvocations(toolchain.readTrace(), 'pdflatex').some((e) => e.argv.includes('-ini')),
          { timeoutMs: 5000, label: 'failed background -ini invocation' }
        );
        await sleep(120);
        assert.deepEqual(listAnyFmtFiles(cache), [], 'failed -ini must leave zero .fmt files in cache');

        toolchain.clearTrace();
        const res2 = await compiler.build();
        assert.equal(res2.ok, true, `build 2 failed: ${res2.transcriptTail}`);
        await sleep(180);
        const ini2 = findInvocations(toolchain.readTrace(), 'pdflatex').filter((e) => e.argv.includes('-ini'));
        assert.equal(ini2.length, 0, 'build 2 must NOT re-trigger -ini for blacklisted failed preamble hash');
      });
    }
  },
  {
    id: 'F2.8-T2-06',
    feature: 'F2.8',
    features: ['F2.8', 'F2.10'],
    name: 'latexmk "Nothing to do / All targets (build/main.pdf) are up-to-date" succeeds with older mtime PDF, honors $out_dir in inplace mode, and retries -g if target PDF is missing',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        projectSubdir: 'Compound BSDE with Deep Signature/arxiv',
        files: {
          'main.tex': SIMPLE_DOC,
          '.latexmkrc': "$pdf_mode = 1;\n$out_dir = 'build';\n"
        },
        settingsPatch: { 'build.engine': 'xelatex', 'build.recipe': 'auto', 'build.outputMode': 'inplace' }
      }, async ({ toolchain, compiler, projectDir }) => {
        // 1. Initial build produces build/main.pdf even when build.outputMode = 'inplace'
        const res1 = await compiler.build();
        const buildPdf = path.join(projectDir, 'build', 'main.pdf');
        assert.equal(res1.ok, true, `initial latexmk build failed: ${res1.transcriptTail}`);
        assert.equal(path.resolve(res1.pdf), path.resolve(buildPdf), 'must discover build/main.pdf even when outputMode=inplace');
        assertValidPdf(res1.pdf, 'F2.8-T2-06 initial build/main.pdf');

        // 2. Backdate build/main.pdf by 120s and make latexmk report "Nothing to do / All targets (build/main.pdf) are up-to-date"
        const past = new Date(Date.now() - 120000);
        await fsp.utimes(buildPdf, past, past);
        // Remove root copy if any so we prove build/main.pdf itself is used
        try { await fsp.rm(path.join(projectDir, 'main.pdf'), { force: true }); } catch {}
        toolchain.clearTrace();
        toolchain.updateConfig({ latexmkUpToDate: true });

        const res2 = await compiler.build();
        assert.equal(res2.ok, true, `up-to-date latexmk build MUST succeed; got ${JSON.stringify({ ok: res2.ok, problems: res2.problems, tail: res2.transcriptTail })}`);
        assert.equal(res2.errorCount, 0, 'up-to-date latexmk build must have 0 errors');
        assert.equal(path.resolve(res2.pdf), path.resolve(buildPdf), 'res2.pdf must point to build/main.pdf');
        assertValidPdf(res2.previewPdf, 'F2.8-T2-06 up-to-date previewPdf');
        assert.equal(findInvocations(toolchain.readTrace(), 'latexmk').length, 1, 'valid up-to-date PDF should not require -g retry');

        // 3. If build/main.pdf is corrupted (0-byte) while latexmk says "Nothing to do", compiler retries with -g and regenerates valid PDF
        await fsp.writeFile(buildPdf, Buffer.alloc(0));
        toolchain.clearTrace();
        const res3 = await compiler.build();
        assert.equal(res3.ok, true, `corrupt up-to-date target should recover via latexmk -g; got ${res3.transcriptTail}`);
        const mkCalls3 = findInvocations(toolchain.readTrace(), 'latexmk');
        assert.equal(mkCalls3.length, 2, 'expected initial check + -g force rebuild');
        assert.ok(mkCalls3[1].argv.includes('-g'), 'retry call must pass -g');
        assertValidPdf(buildPdf, 'F2.8-T2-06 regenerated build/main.pdf');
      });
    }
  },
  {
    id: 'F2.5-T2-06',
    feature: 'F2.5',
    features: ['F2.5'],
    name: 'TeX Live "restricted \\write18 enabled." banner and epstopdf never trigger false needsShellEscape, and live/background flags are preserved in result',
    run: async () => {
      await withCompilerScenario({
        preset: 'texlive-full',
        config: {
          customLogLines: [
            ' restricted \\write18 enabled.',
            'Package shellesc Info: Restricted shell escape is enabled on input line 15.',
            'runsystem(repstopdf --outfile=fig-eps-converted-to.pdf fig.eps)...executed safely (allowed).',
            'runsystem(uname -s > "main.w18")...disabled (restricted).'
          ]
        },
        files: {
          'main.tex': '\\documentclass{article}\n\\usepackage{graphicx,epstopdf}\n\\begin{document}\nHello IJCAI paper.\n\\end{document}\n'
        },
        settingsPatch: { 'build.engine': 'pdflatex', 'build.shellEscape': 'ask' }
      }, async ({ toolchain, compiler }) => {
        const liveRes = await compiler.build({ live: true, background: true });
        assert.equal(liveRes.ok, true, `clean build failed: ${liveRes.transcriptTail}`);
        assert.equal(liveRes.needsShellEscape, false, 'restricted \\write18 banner must NEVER set needsShellEscape=true');
        assert.equal(liveRes.shellEscapePackages, undefined, 'shellEscapePackages must be omitted when needsShellEscape=false');
        assert.equal(liveRes.live, true, 'result.live must reflect options.live');
        assert.equal(liveRes.background, true, 'result.background must reflect options.background');

        // Even if an unrelated ordinary TeX error occurs in a paper using \usepackage{epstopdf}, needsShellEscape stays false
        toolchain.updateConfig({ ordinaryError: true });
        const errRes = await compiler.build();
        assert.equal(errRes.ok, false);
        assert.equal(errRes.needsShellEscape, false, 'ordinary syntax error with epstopdf must NOT prompt for -shell-escape');
        assert.equal(errRes.live, false);
      });
    }
  }
];

module.exports = {
  tier: 2,
  suite: 'part2-compiler',
  tests
};
