'use strict';
/**
 * Executable Fake TeX Toolchain Harness (`tests/e2e/harness/toolchain.js`).
 *
 * Creates an isolated temporary `bin/` directory populated with real, chmod 0o755
 * Node.js executable shims using `#!${process.execPath}` and baked-in paths to
 * `fake-config.json` and `fake-trace.jsonl`. This allows TeXora's real `TexEnv`,
 * `run.js`, and `Compiler` to spawn genuine OS child processes even when `PATH`
 * is isolated to `binDir` (e.g., simulating Perl-less MiKTeX on Linux).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerActiveResource } = require('./workspace');

const RUNTIME_PATH = path.resolve(__dirname, 'shim-runtime.js');

const ALL_TOOLS = Object.freeze([
  // TeX engines
  'pdflatex', 'xelatex', 'lualatex', 'latex', 'platex', 'uplatex',
  // DVI / PostScript converters
  'dvips', 'ps2pdf', 'dvipdfmx', 'gs',
  // Build orchestrator & script runtime
  'latexmk', 'perl',
  // Bibliography tools
  'bibtex', 'bibtex8', 'bibtexu', 'pbibtex', 'upbibtex', 'biber',
  // Index / Glossary tools
  'makeindex', 'makeglossaries', 'makeglossaries-lite', 'xindy',
  // Package managers & utilities
  'mpm', 'tlmgr', 'kpsewhich', 'synctex', 'pdftoppm', 'pdftohtml'
]);

const TEXLIVE_BASE = [
  'pdflatex', 'xelatex', 'lualatex', 'latex', 'platex', 'uplatex',
  'dvips', 'ps2pdf', 'dvipdfmx', 'gs',
  'latexmk', 'perl',
  'bibtex', 'bibtex8', 'bibtexu', 'pbibtex', 'upbibtex', 'biber',
  'makeindex', 'makeglossaries', 'makeglossaries-lite', 'xindy',
  'tlmgr', 'kpsewhich', 'synctex', 'pdftoppm', 'pdftohtml'
];

const MIKTEX_BASE = [
  'pdflatex', 'xelatex', 'lualatex', 'latex',
  'dvips', 'ps2pdf', 'dvipdfmx', 'gs',
  'latexmk', 'perl',
  'bibtex', 'bibtex8', 'biber',
  'makeindex', 'makeglossaries', 'makeglossaries-lite',
  'mpm', 'kpsewhich', 'synctex', 'pdftoppm', 'pdftohtml'
];

const PRESETS = Object.freeze({
  'texlive-full': {
    dirName: path.join('texlive-2025', 'bin'),
    distro: 'texlive',
    tools: [...TEXLIVE_BASE],
    defaultConfig: {}
  },
  'miktex-full': {
    dirName: path.join('miktex', 'bin'),
    distro: 'miktex',
    tools: [...MIKTEX_BASE],
    defaultConfig: {}
  },
  'miktex-no-perl': {
    dirName: path.join('miktex', 'bin'),
    distro: 'miktex',
    tools: MIKTEX_BASE.filter((t) => t !== 'perl'),
    defaultConfig: { requirePerlInPath: true }
  },
  'texlive-no-dvips': {
    dirName: path.join('texlive-2025', 'bin'),
    distro: 'texlive',
    tools: TEXLIVE_BASE.filter((t) => t !== 'dvips' && t !== 'ps2pdf'),
    defaultConfig: {}
  },
  'texlive-dvips-only': {
    dirName: path.join('texlive-2025', 'bin'),
    distro: 'texlive',
    tools: TEXLIVE_BASE.filter((t) => t !== 'dvipdfmx'),
    defaultConfig: {}
  },
  'texlive-no-makeglossaries': {
    dirName: path.join('texlive-2025', 'bin'),
    distro: 'texlive',
    tools: TEXLIVE_BASE.filter((t) => t !== 'makeglossaries' && t !== 'perl'),
    defaultConfig: { perlMissing: true }
  },
  'texlive-no-latexmk': {
    dirName: path.join('texlive-2025', 'bin'),
    distro: 'texlive',
    tools: TEXLIVE_BASE.filter((t) => t !== 'latexmk'),
    defaultConfig: {}
  },
  'japanese-ptex': {
    dirName: path.join('texlive-2025', 'bin'),
    distro: 'texlive',
    tools: [
      'platex', 'uplatex', 'pbibtex', 'upbibtex', 'dvipdfmx',
      'pdflatex', 'xelatex', 'lualatex', 'latex',
      'bibtex', 'bibtex8', 'biber', 'makeindex', 'tlmgr', 'kpsewhich', 'synctex', 'perl'
    ],
    defaultConfig: {}
  },
  'latexmk-only': {
    dirName: path.join('texlive-2025', 'bin'),
    distro: 'texlive',
    tools: ['latexmk'],
    defaultConfig: {}
  }
});

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function buildShimScript({ tool, configPath, tracePath, binDir }) {
  return (
    `#!${process.execPath}\n` +
    `'use strict';\n` +
    `Promise.resolve(require(${JSON.stringify(RUNTIME_PATH)}).main({\n` +
    `  tool: ${JSON.stringify(tool)},\n` +
    `  configPath: ${JSON.stringify(configPath)},\n` +
    `  tracePath: ${JSON.stringify(tracePath)},\n` +
    `  binDir: ${JSON.stringify(binDir)}\n` +
    `})).catch((err) => {\n` +
    `  process.stderr.write('[fake-shim fatal] ' + (err && err.stack || err) + '\\n');\n` +
    `  process.exit(1);\n` +
    `});\n`
  );
}

/**
 * Create an executable fake TeX toolchain in an isolated temp directory.
 *
 * @param {object} [opts]
 * @param {string} [opts.preset='texlive-full']
 * @param {string[]} [opts.tools] - Custom exact tool list (overrides preset list)
 * @param {string[]} [opts.include] - Extra tools to add on top of preset list
 * @param {string[]} [opts.exclude] - Tools to remove from resolved list
 * @param {string} [opts.dirName] - Subdirectory under baseDir for bin/
 * @param {string} [opts.distro] - Distro label ('texlive' | 'miktex')
 * @param {string} [opts.baseDir] - Optional parent directory (caller owns cleanup if passed)
 * @param {object} [opts.config] - Initial fake-config.json overrides
 */
function createFakeToolchain(opts = {}) {
  const presetName = opts.preset || 'texlive-full';
  const presetDef = PRESETS[presetName];
  if (!presetDef && !Array.isArray(opts.tools)) {
    throw new Error(`Unknown fake toolchain preset: "${presetName}"`);
  }

  const baseList = Array.isArray(opts.tools)
    ? [...opts.tools]
    : [...presetDef.tools];
  const includeSet = new Set(Array.isArray(opts.include) ? opts.include : []);
  const excludeSet = new Set(Array.isArray(opts.exclude) ? opts.exclude : []);

  const toolList = [];
  const seen = new Set();
  for (const t of [...baseList, ...includeSet]) {
    if (!excludeSet.has(t) && !seen.has(t)) {
      if (!ALL_TOOLS.includes(t)) {
        throw new Error(`Unsupported fake toolchain binary: "${t}"`);
      }
      seen.add(t);
      toolList.push(t);
    }
  }

  const ownsBaseDir = !opts.baseDir;
  const baseDir = ownsBaseDir
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'texora-e2e-tc-'))
    : path.resolve(opts.baseDir);

  const dirName = opts.dirName || (presetDef ? presetDef.dirName : path.join('texlive-2025', 'bin'));
  const distro = opts.distro || (presetDef ? presetDef.distro : (dirName.toLowerCase().includes('miktex') ? 'miktex' : 'texlive'));
  const binDir = path.join(baseDir, dirName);
  const configPath = path.join(baseDir, 'fake-config.json');
  const tracePath = path.join(baseDir, 'fake-trace.jsonl');
  const statePath = path.join(baseDir, 'fake-pass-state.json');

  let disposed = false;
  let unregister = () => {};
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unregister();
    try {
      if (ownsBaseDir) {
        fs.rmSync(baseDir, { recursive: true, force: true });
      } else {
        fs.rmSync(binDir, { recursive: true, force: true });
        fs.rmSync(configPath, { force: true });
        fs.rmSync(tracePath, { force: true });
        fs.rmSync(statePath, { force: true });
      }
    } catch {}
  };
  unregister = registerActiveResource(dispose, {
    kind: 'fs',
    label: 'fakeToolchain',
    tempDir: ownsBaseDir ? baseDir : ''
  });

  try {
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const initialConfig = {
      distro,
      preset: presetName,
      strictArgOrder: true,
      installedPackages: [],
      packageMap: {},
      ...(presetDef ? presetDef.defaultConfig : {}),
      ...(opts.config || {})
    };
    writeJsonAtomic(configPath, initialConfig);
    fs.writeFileSync(tracePath, '', 'utf8');

    for (const tool of toolList) {
      const shimPath = path.join(binDir, tool);
      fs.writeFileSync(shimPath, buildShimScript({ tool, configPath, tracePath, binDir }), { mode: 0o755 });
      fs.chmodSync(shimPath, 0o755);
    }
  } catch (err) {
    dispose();
    throw err;
  }

  const readTrace = () => {
    try {
      const raw = fs.readFileSync(tracePath, 'utf8');
      return raw
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };

  const clearTrace = () => {
    fs.writeFileSync(tracePath, '', 'utf8');
  };

  const resetPassState = () => {
    try { fs.rmSync(statePath, { force: true }); } catch {}
  };

  const getConfig = () => {
    try {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      return {};
    }
  };

  const updateConfig = (patch) => {
    const cur = getConfig();
    const next = typeof patch === 'function' ? patch(cur) : { ...cur, ...patch };
    writeJsonAtomic(configPath, next);
    return next;
  };

  return {
    binDir,
    baseDir,
    configPath,
    tracePath,
    distro,
    tools: toolList,
    readTrace,
    clearTrace,
    resetPassState,
    getConfig,
    updateConfig,
    dispose
  };
}

module.exports = {
  ALL_TOOLS,
  PRESETS,
  createFakeToolchain
};
