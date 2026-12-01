'use strict';
/**
 * Isolated Workspace & Headless Compiler Environment Harness
 * (`tests/e2e/harness/workspace.js`).
 *
 * Provides guaranteed temp-directory cleanup, Buffer-aware project file seeding,
 * opaque-box headless instantiation of Store + TexEnv + ProjectService + Compiler
 * (NEVER overriding `execute`), process.env save/restore, and clean optional module
 * loading for modules under parallel milestone development.
 */
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const ACTIVE_RESOURCES = new Set(); // { kind: 'env' | 'fs', label, dispose, tempDir }
const ACTIVE_TEMP_DIRS = new Set();
const STALE_TEMP_DIRS = new Set(); // Temp dirs cleaned under timeout; re-swept on process exit

function registerActiveResource(disposeFn, opts = {}) {
  const entry = {
    kind: opts.kind || 'fs',
    label: opts.label || 'resource',
    dispose: disposeFn,
    tempDir: opts.tempDir || ''
  };
  ACTIVE_RESOURCES.add(entry);
  if (entry.tempDir) ACTIVE_TEMP_DIRS.add(entry.tempDir);
  return () => {
    ACTIVE_RESOURCES.delete(entry);
    if (entry.tempDir) ACTIVE_TEMP_DIRS.delete(entry.tempDir);
  };
}

function registerTempDir(dirPath) {
  if (!dirPath) return () => {};
  ACTIVE_TEMP_DIRS.add(dirPath);
  return () => {
    ACTIVE_TEMP_DIRS.delete(dirPath);
  };
}

function cleanupTempDirsSync() {
  const entries = Array.from(ACTIVE_RESOURCES).reverse();
  ACTIVE_RESOURCES.clear();
  for (const entry of entries) {
    if (entry.kind === 'env') {
      try { entry.dispose(); } catch {}
    }
    if (entry.tempDir) ACTIVE_TEMP_DIRS.add(entry.tempDir);
  }
  const allDirs = new Set([...ACTIVE_TEMP_DIRS, ...STALE_TEMP_DIRS]);
  ACTIVE_TEMP_DIRS.clear();
  STALE_TEMP_DIRS.clear();
  for (const dir of allDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

// Passive exit hook (does NOT keep the Node event loop alive; preserves natural-exit hygiene)
process.on('exit', cleanupTempDirsSync);

async function cleanupActiveResources({ isTimeout = false } = {}) {
  const entries = Array.from(ACTIVE_RESOURCES).reverse();
  ACTIVE_RESOURCES.clear();

  const envEntries = entries.filter((e) => e.kind === 'env');
  const fsEntries = entries.filter((e) => e.kind !== 'env');
  const touchedDirs = new Set();

  // Phase 1: Stop compilers, close project watchers, restore env FIRST (LIFO)
  for (const entry of envEntries) {
    try {
      await entry.dispose();
    } catch {}
  }

  // Give killed child processes a brief settle window on timeout before deleting dirs
  if (isTimeout && envEntries.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, 35));
  }

  // Phase 2: Dispose workspaces, toolchains, and withTempDir handles (LIFO)
  for (const entry of fsEntries) {
    if (entry.tempDir) touchedDirs.add(entry.tempDir);
    try {
      await entry.dispose();
    } catch {}
  }

  // If timed out mid-fs-setup (before any env existed), allow in-flight libuv fs ops to settle before final sweep
  if (isTimeout && envEntries.length === 0 && (fsEntries.length > 0 || ACTIVE_TEMP_DIRS.size > 0)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  // Phase 3: Sweep any remaining active temp dirs synchronously
  for (const dir of ACTIVE_TEMP_DIRS) touchedDirs.add(dir);
  ACTIVE_TEMP_DIRS.clear();

  for (const dir of touchedDirs) {
    if (isTimeout) STALE_TEMP_DIRS.add(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

const DEFAULT_SAVED_ENV_KEYS = [
  'PATH',
  'TEXINPUTS',
  'BIBINPUTS',
  'BSTINPUTS',
  'TEXMFHOME',
  'TEXFORMATS',
  'MIKTEX_AUTOINSTALL',
  'openout_any'
];

/**
 * Create a temporary directory, execute `fn(dir)`, and guarantee recursive removal
 * in `finally`.
 *
 * @param {string | Function} prefixOrFn
 * @param {Function} [maybeFn]
 */
async function withTempDir(prefixOrFn, maybeFn) {
  const prefix = typeof prefixOrFn === 'string' ? prefixOrFn : 'texora-e2e-';
  const fn = typeof prefixOrFn === 'function' ? prefixOrFn : maybeFn;
  if (typeof fn !== 'function') {
    throw new TypeError('withTempDir requires a callback function');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let disposed = false;
  let unregister = () => {};
  const cleanup = async () => {
    if (disposed) return;
    disposed = true;
    unregister();
    await fsp.rm(dir, { recursive: true, force: true });
  };
  unregister = registerActiveResource(cleanup, { kind: 'fs', label: 'withTempDir', tempDir: dir });
  try {
    return await fn(dir);
  } finally {
    await cleanup();
  }
}

/**
 * Write a map of `{ relativePath: string | Buffer | Uint8Array }` into `rootDir`,
 * automatically creating all parent directories.
 *
 * @param {string} rootDir
 * @param {Record<string, string | Buffer | Uint8Array>} files
 * @returns {Promise<Record<string, string>>} map of relative path -> absolute path
 */
async function writeProjectFiles(rootDir, files = {}) {
  await fsp.mkdir(rootDir, { recursive: true });
  const written = {};
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
      await fsp.writeFile(abs, content);
    } else {
      await fsp.writeFile(abs, String(content), 'utf8');
    }
    written[rel] = abs;
  }
  return written;
}

/**
 * Load a TeXora module relative to REPO_ROOT.
 * If the module does not yet exist on disk (e.g. during parallel M2/M4 development),
 * throws a structured Error with `code === 'MODULE_NOT_IMPLEMENTED'` so the runner
 * records a clear test failure without crashing the entire harness.
 *
 * @param {string} relPath - Path relative to REPO_ROOT (e.g. 'electron/lib/encoding.js')
 */
function loadOptionalModule(relPath) {
  const absPath = path.resolve(REPO_ROOT, relPath);
  const candidates = [
    absPath,
    absPath.endsWith('.js') || absPath.endsWith('.cjs') ? '' : `${absPath}.js`,
    absPath.endsWith('.js') || absPath.endsWith('.cjs') ? '' : `${absPath}.cjs`
  ].filter(Boolean);
  const resolved = candidates.find((p) => fs.existsSync(p));
  if (!resolved) {
    const err = new Error(`MODULE_NOT_IMPLEMENTED: expected module at ${relPath} (${absPath})`);
    err.code = 'MODULE_NOT_IMPLEMENTED';
    throw err;
  }
  return require(resolved);
}

/**
 * Convenience wrapper to load a repo module relative to REPO_ROOT.
 */
function loadModule(relPath) {
  return require(path.resolve(REPO_ROOT, relPath));
}

/**
 * Create an isolated test workspace directory tree:
 * - `baseDir`: pure ASCII temp root
 * - `userDataDir`: `<baseDir>/userdata`
 * - `fallbackCacheRoot`: `<baseDir>/profile` (pure ASCII, spaceless)
 * - `projectDir`: `<baseDir>/<projectSubdir || 'project'>`
 *
 * @param {object} [opts]
 * @param {string} [opts.prefix='texora-e2e-ws-']
 * @param {string} [opts.projectSubdir='project']
 * @param {Record<string, string | Buffer | Uint8Array>} [opts.files]
 */
async function createTestWorkspace(opts = {}) {
  const prefix = opts.prefix || 'texora-e2e-ws-';
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const userDataDir = path.join(baseDir, 'userdata');
  const fallbackCacheRoot = path.join(baseDir, 'profile');
  const projectDir = path.join(baseDir, opts.projectSubdir || 'project');

  let disposed = false;
  let unregister = () => {};
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    unregister();
    await fsp.rm(baseDir, { recursive: true, force: true });
  };
  unregister = registerActiveResource(dispose, { kind: 'fs', label: 'workspace', tempDir: baseDir });

  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(fallbackCacheRoot, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    if (opts.files) {
      for (const [rel, content] of Object.entries(opts.files)) {
        if (disposed) throw new Error('Workspace disposed during initialization');
        const abs = path.join(projectDir, rel);
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        if (disposed) throw new Error('Workspace disposed during initialization');
        if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
          await fsp.writeFile(abs, content);
        } else {
          await fsp.writeFile(abs, String(content), 'utf8');
        }
      }
    }
    if (disposed) {
      await fsp.rm(baseDir, { recursive: true, force: true });
      throw new Error('Workspace disposed during initialization');
    }
  } catch (err) {
    await dispose();
    throw err;
  }

  return {
    baseDir,
    userDataDir,
    fallbackCacheRoot,
    projectDir,
    writeFiles: (files) => writeProjectFiles(projectDir, files),
    dispose
  };
}

/**
 * Wire real TeXora `Store`, `TexEnv`, `ProjectService`, and `Compiler`
 * (WITHOUT any `execute` override — spawns real OS child processes via `run.js`).
 *
 * @param {object} opts
 * @param {string} [opts.projectDir] - Project root directory (alias: `opts.workspaceDir`)
 * @param {string} [opts.workspaceDir] - Alias for `opts.projectDir`
 * @param {string} opts.userDataDir - Isolated userData dir for Store & TexEnv cache
 * @param {string} [opts.fallbackCacheRoot] - Pure ASCII fallback cache root
 * @param {string} [opts.fakeBinDir] - Path to fake TeX bin directory
 * @param {object} [opts.toolchain] - Toolchain handle from createFakeToolchain()
 * @param {Record<string, any>} [opts.settingsPatch] - Dotted settings applied via store.set()
 * @param {object} [opts.seedSettings] - Raw settings.json written BEFORE `new Store(userDataDir)`
 * @param {boolean} [opts.isolatePath=false] - Restrict process.env.PATH strictly to fakeBinDir
 * @param {Record<string, string | undefined>} [opts.extraEnv] - Additional process.env overrides
 * @param {boolean} [opts.openProject=true] - Call `await project.open(projectDir)` automatically
 */
async function createHeadlessCompilerEnv(opts = {}) {
  const projectDir = opts.projectDir || opts.workspaceDir;
  const userDataDir = opts.userDataDir;
  const fallbackCacheRoot = opts.fallbackCacheRoot || path.join(path.dirname(userDataDir), 'profile');
  const fakeBinDir = opts.fakeBinDir || (opts.toolchain && opts.toolchain.binDir) || '';
  const settingsPatch = opts.settingsPatch || {};
  const isolatePath = Boolean(opts.isolatePath);
  const openProject = opts.openProject !== false;

  if (!projectDir) throw new Error('createHeadlessCompilerEnv requires projectDir (or workspaceDir)');
  if (!userDataDir) throw new Error('createHeadlessCompilerEnv requires userDataDir');

  await fsp.mkdir(projectDir, { recursive: true });
  await fsp.mkdir(userDataDir, { recursive: true });
  await fsp.mkdir(fallbackCacheRoot, { recursive: true });

  if (opts.seedSettings) {
    await fsp.writeFile(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify(opts.seedSettings, null, 2),
      'utf8'
    );
  }

  // Save process.env before any mutations
  const envKeys = new Set(DEFAULT_SAVED_ENV_KEYS);
  if (opts.extraEnv) {
    for (const k of Object.keys(opts.extraEnv)) envKeys.add(k);
  }
  const savedEnv = {};
  for (const k of envKeys) {
    savedEnv[k] = process.env[k];
  }

  let project = null;
  let compiler = null;

  const restoreEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  let disposed = false;
  let unregister = () => {};
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unregister();
    try { if (compiler) compiler.stop(); } catch {}
    try { if (project) project.close(); } catch {}
    restoreEnv();
  };
  unregister = registerActiveResource(dispose, { kind: 'env', label: 'headlessCompilerEnv' });

  try {
    if (isolatePath) {
      process.env.PATH = fakeBinDir;
    }
    if (opts.extraEnv) {
      for (const [k, v] of Object.entries(opts.extraEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = String(v);
      }
    }

    const { Store } = loadModule('electron/lib/store.js');
    const { TexEnv } = loadModule('electron/lib/texenv.js');
    const { ProjectService } = loadModule('electron/lib/fsops.js');
    const { Compiler } = loadModule('electron/lib/compiler.js');

    const store = new Store(userDataDir);
    if (fakeBinDir) {
      store.set('tex.binPath', fakeBinDir);
    }
    for (const [k, v] of Object.entries(settingsPatch)) {
      store.set(k, v);
    }

    const tex = new TexEnv(store, userDataDir);
    const texInfo = tex.detect();

    project = new ProjectService(store, userDataDir);
    if (openProject) {
      await project.open(projectDir);
      if (disposed) {
        try { project.close(); } catch {}
        throw new Error('Headless compiler env disposed during initialization');
      }
    }

    const events = [];
    compiler = new Compiler({
      store,
      project,
      tex,
      history: null,
      fallbackCacheRoot,
      send: (channel, payload) => events.push({ channel, payload, at: Date.now() })
      // NOTE: `execute` is intentionally omitted so Compiler spawns real OS child processes!
    });

    if (disposed) {
      try { compiler.stop(); } catch {}
      try { project.close(); } catch {}
      restoreEnv();
      throw new Error('Headless compiler env disposed during initialization');
    }

    return {
      store,
      tex,
      texInfo,
      project,
      compiler,
      events,
      projectDir,
      userDataDir,
      fallbackCacheRoot,
      dispose
    };
  } catch (err) {
    dispose();
    throw err;
  }
}

/**
 * Load an optional repo module supporting both CJS and ESM (`src/js/*.js`).
 * Preserves `err.code === 'MODULE_NOT_IMPLEMENTED'` when the file is absent.
 *
 * @param {string} relPath
 */
async function loadOptionalEsmOrCjs(relPath) {
  const absPath = path.resolve(REPO_ROOT, relPath);
  const hasExt = absPath.endsWith('.js') || absPath.endsWith('.cjs') || absPath.endsWith('.mjs');
  const candidates = hasExt
    ? [absPath]
    : [absPath, `${absPath}.js`, `${absPath}.cjs`, `${absPath}.mjs`];
  const resolved = candidates.find((p) => fs.existsSync(p));
  if (!resolved) {
    return loadOptionalModule(relPath);
  }
  try {
    return require(resolved);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_IMPLEMENTED') throw err;
    return await import(pathToFileURL(resolved).href);
  }
}

/**
 * Unified opaque-box adapter for M4's `src/js/engine-detect.js`.
 *
 * Supports BOTH calling conventions used across Tiers 1-4:
 *   runEngineDetect(projectDir, rootRel = 'main.tex', opts = {})
 *   runEngineDetect({ rootFile, projectDir, rootDir, root, projectRoot, project, readFile })
 *
 * Supplies all canonical object keys `{ rootFile, root, rootDir, projectRoot, readFile, readText }`
 * and supports positional `(rootFile, readFile, { root, rootDir, projectRoot })` when
 * `fn.length >= 2` or on fallback — NEVER passing `rootText` as `rootFile`.
 */
async function runEngineDetect(arg1, arg2 = 'main.tex', arg3 = {}) {
  let projectDir;
  let rootFile;
  let opts;
  if (arg1 && typeof arg1 === 'object') {
    opts = arg1;
    projectDir =
      opts.projectDir ||
      opts.rootDir ||
      opts.root ||
      opts.projectRoot ||
      (opts.rootFile ? path.dirname(opts.rootFile) : '');
    rootFile = opts.rootFile || 'main.tex';
  } else {
    projectDir = String(arg1 || '');
    rootFile = arg2 || 'main.tex';
    opts = arg3 && typeof arg3 === 'object' ? arg3 : {};
  }

  const mod = await loadOptionalEsmOrCjs('src/js/engine-detect.js');
  const fn =
    mod.detectProjectEngine ||
    mod.detectEngine ||
    mod.autoDetectEngine ||
    mod.selectEngine ||
    mod.detectEngineForProject ||
    (typeof mod.default === 'function' ? mod.default : null);

  if (typeof fn !== 'function') {
    throw new Error(
      `src/js/engine-detect.js must export a public engine detection function; exports=${JSON.stringify(Object.keys(mod || {}))}`
    );
  }

  const absRootFile = path.isAbsolute(rootFile) ? rootFile : path.resolve(projectDir, rootFile);

  let readTextFileFn = null;
  try {
    ({ readTextFile: readTextFileFn } = loadModule('electron/lib/encoding.js'));
  } catch {}

  const readFile = typeof opts.readFile === 'function'
    ? opts.readFile
    : async (fp) => {
        const abs = path.isAbsolute(fp) ? fp : path.resolve(projectDir, fp);
        if (opts.project && typeof opts.project.read === 'function') {
          const r = await opts.project.read(abs);
          return r && typeof r.text === 'string' ? r.text : '';
        }
        if (typeof readTextFileFn === 'function') {
          const dec = await readTextFileFn(abs);
          return dec && typeof dec.text === 'string' ? dec.text : '';
        }
        return fsp.readFile(abs, 'utf8');
      };

  const canonicalOpts = {
    rootFile: absRootFile,
    root: projectDir,
    rootDir: projectDir,
    projectRoot: projectDir,
    readFile,
    readText: readFile
  };
  const positionalOpts = {
    root: projectDir,
    rootDir: projectDir,
    projectRoot: projectDir
  };

  const extractEngine = (res) => {
    if (typeof res === 'string' && res.trim()) return res.trim();
    if (res && typeof res === 'object' && typeof res.engine === 'string' && res.engine.trim()) {
      return res.engine.trim();
    }
    return '';
  };

  let res;
  if (fn.length >= 2) {
    try {
      res = await fn(absRootFile, readFile, positionalOpts);
      if (!extractEngine(res)) {
        const fallback = await fn(canonicalOpts);
        if (extractEngine(fallback)) res = fallback;
      }
    } catch {
      res = await fn(canonicalOpts);
    }
  } else {
    try {
      res = await fn(canonicalOpts);
      if (!extractEngine(res)) {
        const fallback = await fn(absRootFile, readFile, positionalOpts);
        if (extractEngine(fallback)) res = fallback;
      }
    } catch {
      res = await fn(absRootFile, readFile, positionalOpts);
    }
  }

  const engine = extractEngine(res);
  if (!engine) {
    throw new Error(`Unexpected engine-detect return value: ${JSON.stringify(res)}`);
  }
  return engine;
}

module.exports = {
  REPO_ROOT,
  registerActiveResource,
  registerTempDir,
  cleanupActiveResources,
  withTempDir,
  writeProjectFiles,
  createTestWorkspace,
  createHeadlessCompilerEnv,
  loadOptionalModule,
  loadOptionalEsmOrCjs,
  runEngineDetect,
  loadModule
};
