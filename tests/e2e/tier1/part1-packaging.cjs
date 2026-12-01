'use strict';
/**
 * TeXora E2E Suite — Tier 1 (Happy Path): Part 1 Packaging & Bundle Optimization
 *
 * Covers F1.1–F1.5 (5 tests each = 25 tests):
 * - F1.1: Trim packaged `docs/` & `samples/`
 * - F1.2: Prune Electron Chromium locales
 * - F1.3: Maximum packaging compression (`compression: "maximum"`, NSIS `differentialPackage: false`, DMG `ULFO`)
 * - F1.4: Minimal Monaco Editor bundle (`editor.api` + minimal contributions)
 * - F1.5: Trim KaTeX `.woff`/`.ttf` fonts & remove PDF.js `openjpeg_nowasm_fallback.js`
 *
 * Strictly opaque-box: inspects `package.json`, `vite.config.js`, `scripts/package-release.cjs`,
 * `src/` public imports/exports, `electron/locales/*.json`, and built `dist/` artifacts.
 * Built `dist/` tests fail loudly (never silently skip) if `dist/` is absent.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { REPO_ROOT } = require('../harness/workspace');

function readPackageJson() {
  const pkgPath = path.join(REPO_ROOT, 'package.json');
  assert.ok(fs.existsSync(pkgPath), `Missing package.json at ${pkgPath}`);
  return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
}

function globToRegExp(pattern) {
  let p = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '^';
  let i = 0;
  while (i < p.length) {
    if (p[i] === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') {
        re += '(?:.+/)?';
        i += 3;
      } else {
        re += '.*';
        i += 2;
      }
    } else if (p[i] === '*') {
      re += '[^/]*';
      i += 1;
    } else if (p[i] === '?') {
      re += '[^/]';
      i += 1;
    } else {
      re += p[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re);
}

/**
 * Evaluate electron-builder `build.files` patterns in order against a POSIX relative file path.
 */
function matchesBuildFiles(relPath, patterns) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  let included = false;
  for (const raw of patterns) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('!')) {
      const negRe = globToRegExp(trimmed.slice(1));
      if (negRe.test(rel)) included = false;
    } else {
      const posRe = globToRegExp(trimmed);
      if (posRe.test(rel)) included = true;
    }
  }
  return included;
}

function walkRepoFiles(dirRel, out = []) {
  const abs = path.join(REPO_ROOT, dirRel);
  if (!fs.existsSync(abs)) return out;
  const entries = fs.readdirSync(abs, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === '.tmp' || ent.name === 'release') {
      continue;
    }
    const rel = dirRel ? `${dirRel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      walkRepoFiles(rel, out);
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function requireDistDir() {
  const distDir = path.join(REPO_ROOT, 'dist');
  const assetsDir = path.join(distDir, 'assets');
  assert.ok(
    fs.existsSync(distDir) && fs.existsSync(assetsDir),
    `Built renderer output not found at ${distDir}. Run "npm ci && npm run build" before Part 1 dist/ E2E verification.`
  );
  return { distDir, assetsDir, assetFiles: fs.readdirSync(assetsDir) };
}

function walkSourceJsFiles(dirAbs, out = []) {
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dirAbs, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'public') continue;
      walkSourceJsFiles(full, out);
    } else if (/\.(?:js|mjs|cjs|ts)$/i.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

function readBuiltCssFiles(assetsDir, assetFiles) {
  return assetFiles
    .filter((f) => f.endsWith('.css'))
    .map((f) => ({
      name: f,
      content: fs.readFileSync(path.join(assetsDir, f), 'utf8')
    }));
}

const tests = [
  // =========================================================================
  // F1.1 — Trim packaged docs/ & samples/ (5 Tier 1 tests)
  // =========================================================================
  {
    id: 'F1.1-T1-01',
    feature: 'F1.1',
    features: ['F1.1'],
    name: 'package.json build.files replaces broad docs/**/* with docs/licenses/**/*',
    run: async () => {
      const pkg = readPackageJson();
      const files = pkg.build?.files;
      assert.ok(Array.isArray(files), 'package.json build.files must be an array');
      assert.ok(
        !files.includes('docs/**/*') && !files.includes('docs/**'),
        `build.files must NOT include broad docs/**/*; found: ${JSON.stringify(files)}`
      );
      assert.ok(
        files.some((p) => typeof p === 'string' && !p.startsWith('!') && p.startsWith('docs/licenses')),
        `build.files must retain a positive docs/licenses pattern; found: ${JSON.stringify(files)}`
      );
    }
  },
  {
    id: 'F1.1-T1-02',
    feature: 'F1.1',
    features: ['F1.1'],
    name: 'package.json build.files removes samples/**/* and redundant !samples/** negations',
    run: async () => {
      const pkg = readPackageJson();
      const files = pkg.build?.files || [];
      const positiveSamples = files.filter((p) => typeof p === 'string' && !p.startsWith('!') && /(?:^|\/)samples(?:\/|$)/i.test(p));
      const negSamples = files.filter((p) => typeof p === 'string' && p.startsWith('!') && /samples/i.test(p));
      assert.deepEqual(positiveSamples, [], `build.files must not include samples/: ${JSON.stringify(positiveSamples)}`);
      assert.deepEqual(negSamples, [], `redundant !samples/** negations should be cleaned up: ${JSON.stringify(negSamples)}`);
    }
  },
  {
    id: 'F1.1-T1-03',
    feature: 'F1.1',
    features: ['F1.1'],
    name: 'package.json build.files preserves all essential runtime, legal, icon, and skills files',
    run: async () => {
      const pkg = readPackageJson();
      const files = pkg.build?.files || [];
      const licenseFiles = fs.readdirSync(path.join(REPO_ROOT, 'docs', 'licenses')).map((f) => `docs/licenses/${f}`);
      assert.ok(licenseFiles.length >= 3, `Expected >= 3 license files under docs/licenses, found ${licenseFiles.length}`);
      const required = [
        'dist/index.html',
        'electron/main.js',
        'package.json',
        'LICENSE',
        'THIRD_PARTY_NOTICES.md',
        'README.md',
        'skills/lieflat-less-ai-tone.md',
        'build/icon.ico',
        'build/icon.png',
        ...licenseFiles
      ];
      for (const rel of required) {
        assert.ok(
          matchesBuildFiles(rel, files),
          `Essential packaged file "${rel}" must match build.files (${JSON.stringify(files)})`
        );
      }
    }
  },
  {
    id: 'F1.1-T1-04',
    feature: 'F1.1',
    features: ['F1.1'],
    name: 'Evaluating build.files against real workspace excludes all docs/screenshots/ & samples/ while matching docs/licenses/',
    run: async () => {
      const pkg = readPackageJson();
      const files = pkg.build?.files || [];
      const screenshotFiles = walkRepoFiles('docs/screenshots');
      const sampleFiles = walkRepoFiles('samples');
      const licenseFiles = walkRepoFiles('docs/licenses');
      assert.ok(screenshotFiles.length > 0, 'Workspace fixture check: docs/screenshots should exist in git repo');
      assert.ok(sampleFiles.length > 0, 'Workspace fixture check: samples/ should exist in git repo');
      assert.ok(licenseFiles.length >= 3, 'Workspace fixture check: docs/licenses/ should contain license files');

      const matchedScreenshots = screenshotFiles.filter((f) => matchesBuildFiles(f, files));
      const matchedSamples = sampleFiles.filter((f) => matchesBuildFiles(f, files));
      const matchedLicenses = licenseFiles.filter((f) => matchesBuildFiles(f, files));

      assert.deepEqual(matchedScreenshots, [], `Expected 0 screenshots matched, got ${matchedScreenshots.length}`);
      assert.deepEqual(matchedSamples, [], `Expected 0 sample files matched, got ${matchedSamples.length}`);
      assert.equal(matchedLicenses.length, licenseFiles.length, 'Every file under docs/licenses/ must be matched');
    }
  },
  {
    id: 'F1.1-T1-05',
    feature: 'F1.1',
    features: ['F1.1'],
    name: 'Total size of matched non-code packaged assets (outside dist/ and electron/) is strictly < 2 MB',
    run: async () => {
      const pkg = readPackageJson();
      const files = pkg.build?.files || [];
      const allRepo = walkRepoFiles('');
      let totalBytes = 0;
      const counted = [];
      for (const rel of allRepo) {
        if (rel.startsWith('dist/') || rel.startsWith('electron/')) continue;
        if (!matchesBuildFiles(rel, files)) continue;
        const size = fs.statSync(path.join(REPO_ROOT, rel)).size;
        totalBytes += size;
        counted.push({ rel, size });
      }
      assert.ok(counted.length >= 5, `Expected at least 5 non-code packaged files (LICENSE, icons, licenses, skills), got ${counted.length}`);
      const limitBytes = 2 * 1024 * 1024;
      assert.ok(
        totalBytes < limitBytes,
        `Matched non-code packaged assets (${totalBytes} bytes) must be < ${limitBytes} bytes (baseline was >33 MB)`
      );
    }
  },

  // =========================================================================
  // F1.2 — Prune Electron Chromium locales (5 Tier 1 tests)
  // =========================================================================
  {
    id: 'F1.2-T1-01',
    feature: 'F1.2',
    features: ['F1.2'],
    name: 'package.json build.electronLanguages is configured as a non-empty array',
    run: async () => {
      const pkg = readPackageJson();
      assert.ok(
        Array.isArray(pkg.build?.electronLanguages) && pkg.build.electronLanguages.length > 0,
        `build.electronLanguages must be a non-empty array, got ${JSON.stringify(pkg.build?.electronLanguages)}`
      );
    }
  },
  {
    id: 'F1.2-T1-02',
    feature: 'F1.2',
    features: ['F1.2'],
    name: 'build.electronLanguages includes all required TeXora UI locales (en-US, zh-CN, zh-TW, ja)',
    run: async () => {
      const pkg = readPackageJson();
      const langs = pkg.build?.electronLanguages || [];
      for (const req of ['en-US', 'zh-CN', 'zh-TW', 'ja']) {
        assert.ok(
          langs.includes(req),
          `build.electronLanguages must include "${req}"; got ${JSON.stringify(langs)}`
        );
      }
    }
  },
  {
    id: 'F1.2-T1-03',
    feature: 'F1.2',
    features: ['F1.2'],
    name: 'build.electronLanguages is strictly pruned (<= 6 unique locales vs ~55 Electron default)',
    run: async () => {
      const pkg = readPackageJson();
      const langs = pkg.build?.electronLanguages || [];
      assert.ok(langs.length >= 4 && langs.length <= 6, `Expected 4–6 pruned locales, got ${langs.length}: ${JSON.stringify(langs)}`);
      const unique = new Set(langs);
      assert.equal(unique.size, langs.length, `build.electronLanguages must not contain duplicates: ${JSON.stringify(langs)}`);
    }
  },
  {
    id: 'F1.2-T1-04',
    feature: 'F1.2',
    features: ['F1.2'],
    name: 'build.electronLanguages maintains parity with all shipped electron/locales/*.json dictionaries',
    run: async () => {
      const pkg = readPackageJson();
      const langs = new Set(pkg.build?.electronLanguages || []);
      const localeDir = path.join(REPO_ROOT, 'electron', 'locales');
      const localeFiles = fs.readdirSync(localeDir).filter((f) => f.endsWith('.json'));
      assert.ok(localeFiles.length >= 2, `Expected >= 2 locale dictionaries in ${localeDir}`);
      // Built-in default UI language is zh-CN
      assert.ok(langs.has('zh-CN'), 'Default UI language zh-CN must be in electronLanguages');
      for (const f of localeFiles) {
        const stem = path.basename(f, '.json').toLowerCase();
        const hasMatch = Array.from(langs).some((tag) => tag.toLowerCase() === stem || tag.toLowerCase().startsWith(stem + '-'));
        assert.ok(
          hasMatch,
          `Shipped dictionary "${f}" has no matching locale in build.electronLanguages (${JSON.stringify([...langs])})`
        );
      }
    }
  },
  {
    id: 'F1.2-T1-05',
    feature: 'F1.2',
    features: ['F1.2'],
    name: 'Every entry in build.electronLanguages matches valid Chromium .pak/.lproj locale tag syntax',
    run: async () => {
      const pkg = readPackageJson();
      const langs = pkg.build?.electronLanguages || [];
      assert.ok(langs.length > 0, 'build.electronLanguages must be non-empty');
      const chromiumLocaleRe = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;
      for (const tag of langs) {
        assert.match(
          String(tag),
          chromiumLocaleRe,
          `Invalid Chromium locale tag "${tag}" in build.electronLanguages`
        );
      }
    }
  },

  // =========================================================================
  // F1.3 — Maximum packaging compression (5 Tier 1 tests)
  // =========================================================================
  {
    id: 'F1.3-T1-01',
    feature: 'F1.3',
    features: ['F1.3'],
    name: 'package.json sets top-level build.compression to "maximum"',
    run: async () => {
      const pkg = readPackageJson();
      assert.equal(pkg.build?.compression, 'maximum', 'build.compression must be strictly "maximum"');
    }
  },
  {
    id: 'F1.3-T1-02',
    feature: 'F1.3',
    features: ['F1.3'],
    name: 'package.json explicitly sets build.nsis.differentialPackage to boolean false',
    run: async () => {
      const pkg = readPackageJson();
      assert.strictEqual(
        pkg.build?.nsis?.differentialPackage,
        false,
        'build.nsis.differentialPackage must be strictly false to preserve solid maximum LZMA NSIS compression'
      );
    }
  },
  {
    id: 'F1.3-T1-03',
    feature: 'F1.3',
    features: ['F1.3'],
    name: 'package.json configures macOS build.dmg.format to "ULFO"',
    run: async () => {
      const pkg = readPackageJson();
      assert.equal(pkg.build?.dmg?.format, 'ULFO', 'build.dmg.format must be strictly "ULFO" (LZFSE)');
    }
  },
  {
    id: 'F1.3-T1-04',
    feature: 'F1.3',
    features: ['F1.3'],
    name: 'Existing ASAR, NSIS installer, and macOS dmg target settings remain intact',
    run: async () => {
      const pkg = readPackageJson();
      assert.strictEqual(pkg.build?.asar, true, 'build.asar must remain true');
      assert.strictEqual(pkg.build?.nsis?.oneClick, false, 'build.nsis.oneClick must remain false');
      assert.strictEqual(pkg.build?.nsis?.perMachine, true, 'build.nsis.perMachine must remain true');
      assert.equal(pkg.build?.nsis?.include, 'build/installer.nsh', 'build.nsis.include must remain build/installer.nsh');
      const macTargets = pkg.build?.mac?.target || [];
      const dmgTarget = macTargets.find((t) => (typeof t === 'string' ? t === 'dmg' : t?.target === 'dmg'));
      assert.ok(dmgTarget, 'build.mac.target must retain dmg target');
      if (typeof dmgTarget === 'object') {
        assert.ok(dmgTarget.arch.includes('arm64') && dmgTarget.arch.includes('x64'), 'macOS dmg must retain arm64 and x64');
      }
    }
  },
  {
    id: 'F1.3-T1-05',
    feature: 'F1.3',
    features: ['F1.3'],
    name: 'scripts/package-release.cjs does not override build.compression or build.dmg.format with weaker values',
    run: async () => {
      const scriptPath = path.join(REPO_ROOT, 'scripts', 'package-release.cjs');
      assert.ok(fs.existsSync(scriptPath), `Missing ${scriptPath}`);
      const src = fs.readFileSync(scriptPath, 'utf8');
      assert.ok(
        !/compression\s*:\s*['"](?:normal|store)['"]/i.test(src),
        'package-release.cjs must not weaken compression to normal/store'
      );
      assert.ok(
        !/format\s*:\s*['"](?:UDZO|UDBZ|UDRW|UDRO|UDCO)['"]/i.test(src),
        'package-release.cjs must not override dmg.format away from ULFO'
      );
    }
  },

  // =========================================================================
  // F1.4 — Minimal Monaco Editor bundle (5 Tier 1 tests)
  // =========================================================================
  {
    id: 'F1.4-T1-01',
    feature: 'F1.4',
    features: ['F1.4'],
    name: 'Zero imports of monaco-editor editor.main or bare "monaco-editor" anywhere under src/',
    run: async () => {
      const srcFiles = walkSourceJsFiles(path.join(REPO_ROOT, 'src'));
      assert.ok(srcFiles.length > 0, 'Expected source files under src/');
      const offenders = [];
      for (const file of srcFiles) {
        const content = fs.readFileSync(file, 'utf8');
        // Strip single-line and block comments so explanatory comments do not false-positive
        const codeOnly = content
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '');
        if (/editor\.main\b/.test(codeOnly) || /(?:import|from|require)\s*\(?['"]monaco-editor['"]/.test(codeOnly)) {
          offenders.push(path.relative(REPO_ROOT, file));
        }
      }
      assert.deepEqual(offenders, [], `Found forbidden full Monaco editor.main / bare imports in: ${JSON.stringify(offenders)}`);
    }
  },
  {
    id: 'F1.4-T1-02',
    feature: 'F1.4',
    features: ['F1.4'],
    name: 'Shared src/js/monaco.js bootstraps editor.api and both editor.js and editor-themes.js import it',
    run: async () => {
      const monacoPath = path.join(REPO_ROOT, 'src', 'js', 'monaco.js');
      assert.ok(fs.existsSync(monacoPath), `Expected shared lean bootstrap at ${monacoPath}`);
      const monacoSrc = fs.readFileSync(monacoPath, 'utf8');
      assert.match(
        monacoSrc,
        /monaco-editor\/esm\/vs\/editor\/editor\.api/,
        'src/js/monaco.js must import/export from monaco-editor/esm/vs/editor/editor.api'
      );
      const editorSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'js', 'editor.js'), 'utf8');
      const themesSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'js', 'editor-themes.js'), 'utf8');
      assert.match(editorSrc, /from\s+['"]\.\/monaco\.js['"]/, 'src/js/editor.js must import Monaco from ./monaco.js');
      assert.match(themesSrc, /from\s+['"]\.\/monaco\.js['"]/, 'src/js/editor-themes.js must import Monaco from ./monaco.js');
    }
  },
  {
    id: 'F1.4-T1-03',
    feature: 'F1.4',
    features: ['F1.4'],
    name: 'src/js/monaco.js wires required core contributions and src/js/editor.js retains public exports',
    run: async () => {
      const monacoSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'js', 'monaco.js'), 'utf8');
      const requiredImports = [
        'diffEditor.contribution',
        'suggestController',
        'hoverContribution',
        'gotoError',
        'folding',
        'codicon'
      ];
      for (const contrib of requiredImports) {
        assert.ok(
          monacoSrc.includes(contrib),
          `src/js/monaco.js must import required contribution "${contrib}"`
        );
      }
      const editorSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'js', 'editor.js'), 'utf8');
      assert.match(editorSrc, /export\s+function\s+clearMathPreviewCache\b/, 'editor.js must export clearMathPreviewCache');
      assert.match(editorSrc, /export\s+class\s+EditorController\b/, 'editor.js must export EditorController');
      assert.match(editorSrc, /export\s*\{[^}]*\bmonaco\b[^}]*\bdefineThemes\b|export\s*\{[^}]*\bdefineThemes\b[^}]*\bmonaco\b/, 'editor.js must re-export monaco and defineThemes');
    }
  },
  {
    id: 'F1.4-T1-04',
    feature: 'F1.4',
    features: ['F1.4'],
    name: 'Built dist/assets/monaco-*.js exists and stays within lean minified size budget',
    run: async () => {
      const { assetsDir, assetFiles } = requireDistDir();
      const monacoChunks = assetFiles.filter((f) => /^monaco-.*\.js$/.test(f));
      assert.equal(monacoChunks.length, 1, `Expected 1 monaco-*.js chunk in dist/assets, found ${JSON.stringify(monacoChunks)}`);
      const size = fs.statSync(path.join(assetsDir, monacoChunks[0])).size;
      assert.ok(size > 300 * 1024, `Monaco chunk (${size} bytes) unexpectedly tiny; likely broken build`);
      assert.ok(
        size < 4.0 * 1024 * 1024,
        `Monaco chunk (${size} bytes) exceeds 4.0 MB lean budget (full editor.main pulls >5 MB + dozens of language chunks)`
      );
      // Verify no explosion of basic-language chunks emitted alongside monaco-*.js
      const jsChunks = assetFiles.filter((f) => f.endsWith('.js'));
      assert.ok(
        jsChunks.length <= 6,
        `Expected <= 6 JS chunks in lean dist/assets/ (index, monaco, editor.worker), found ${jsChunks.length}: ${JSON.stringify(jsChunks)}`
      );
    }
  },
  {
    id: 'F1.4-T1-05',
    feature: 'F1.4',
    features: ['F1.4'],
    name: 'Built dist/assets/ retains codicon-*.ttf and editor.worker-*.js with zero extraneous language workers',
    run: async () => {
      const { assetsDir, assetFiles } = requireDistDir();
      const codicons = assetFiles.filter((f) => /^codicon-.*\.ttf$/i.test(f));
      assert.ok(codicons.length >= 1, `Expected codicon-*.ttf in dist/assets/, found ${JSON.stringify(assetFiles)}`);
      assert.ok(fs.statSync(path.join(assetsDir, codicons[0])).size > 50 * 1024, 'codicon-*.ttf must be non-empty (> 50 KB)');

      const editorWorkers = assetFiles.filter((f) => /^editor\.worker-.*\.js$/i.test(f));
      assert.ok(editorWorkers.length >= 1, 'Expected editor.worker-*.js in dist/assets/');

      const extraWorkers = assetFiles.filter((f) => /^(?:ts|typescript|json|css|html)\.worker.*\.js$/i.test(f));
      assert.deepEqual(extraWorkers, [], `Extraneous Monaco language workers must not be emitted: ${JSON.stringify(extraWorkers)}`);
    }
  },

  // =========================================================================
  // F1.5 — Trim KaTeX fonts & PDF.js WASM fallback (5 Tier 1 tests)
  // =========================================================================
  {
    id: 'F1.5-T1-01',
    feature: 'F1.5',
    features: ['F1.5'],
    name: 'Source deletes openjpeg_nowasm_fallback.js while preserving valid WASM binaries',
    run: async () => {
      const wasmDir = path.join(REPO_ROOT, 'src', 'public', 'pdfjs', 'wasm');
      assert.ok(
        !fs.existsSync(path.join(wasmDir, 'openjpeg_nowasm_fallback.js')),
        'src/public/pdfjs/wasm/openjpeg_nowasm_fallback.js must be deleted'
      );
      for (const bin of ['openjpeg.wasm', 'jbig2.wasm', 'qcms_bg.wasm']) {
        const full = path.join(wasmDir, bin);
        assert.ok(fs.existsSync(full), `Required WASM binary missing: ${full}`);
        const buf = fs.readFileSync(full);
        assert.ok(buf.length > 50 * 1024, `${bin} unexpectedly small (${buf.length} bytes)`);
        assert.equal(buf[0], 0x00, `${bin} must start with WASM magic 0x00`);
        assert.equal(buf.subarray(1, 4).toString('ascii'), 'asm', `${bin} must have "asm" magic bytes`);
      }
    }
  },
  {
    id: 'F1.5-T1-02',
    feature: 'F1.5',
    features: ['F1.5'],
    name: 'Built dist/pdfjs/wasm/ omits openjpeg_nowasm_fallback.js and copies intact WASM binaries',
    run: async () => {
      const { distDir } = requireDistDir();
      const srcWasmDir = path.join(REPO_ROOT, 'src', 'public', 'pdfjs', 'wasm');
      const distWasmDir = path.join(distDir, 'pdfjs', 'wasm');
      assert.ok(fs.existsSync(distWasmDir), `Missing built WASM dir ${distWasmDir}`);
      assert.ok(
        !fs.existsSync(path.join(distWasmDir, 'openjpeg_nowasm_fallback.js')),
        'dist/pdfjs/wasm/openjpeg_nowasm_fallback.js must NOT exist'
      );
      for (const bin of ['openjpeg.wasm', 'jbig2.wasm', 'qcms_bg.wasm']) {
        const srcSize = fs.statSync(path.join(srcWasmDir, bin)).size;
        const distPath = path.join(distWasmDir, bin);
        assert.ok(fs.existsSync(distPath), `Missing built WASM binary ${distPath}`);
        assert.equal(fs.statSync(distPath).size, srcSize, `${bin} size mismatch between src and dist`);
      }
    }
  },
  {
    id: 'F1.5-T1-03',
    feature: 'F1.5',
    features: ['F1.5'],
    name: 'Built dist/assets/ ships 20 woff2 KaTeX fonts (emitted + inlined) and 0 KaTeX .woff/.ttf files',
    run: async () => {
      const { assetsDir, assetFiles } = requireDistDir();
      const woff2Files = assetFiles.filter((f) => /^KaTeX_.*\.woff2$/i.test(f));
      const woffFiles = assetFiles.filter((f) => /^KaTeX_.*\.woff$/i.test(f));
      const ttfFiles = assetFiles.filter((f) => /^KaTeX_.*\.ttf$/i.test(f));

      assert.deepEqual(woffFiles, [], `Expected 0 KaTeX .woff files in dist/assets/, found ${JSON.stringify(woffFiles)}`);
      assert.deepEqual(ttfFiles, [], `Expected 0 KaTeX .ttf files in dist/assets/, found ${JSON.stringify(ttfFiles)}`);
      assert.ok(woff2Files.length >= 19 && woff2Files.length <= 20, `Expected 19–20 emitted KaTeX .woff2 files, found ${woff2Files.length}`);

      for (const f of woff2Files) {
        const buf = fs.readFileSync(path.join(assetsDir, f));
        assert.ok(buf.length > 3000, `${f} unexpectedly small (${buf.length} bytes)`);
        assert.equal(buf.subarray(0, 4).toString('ascii'), 'wOF2', `${f} must start with wOF2 magic bytes`);
      }

      // Vite may inline small KaTeX_Size3-Regular.woff2 (<4 KB) as data:font/woff2 in CSS
      const cssAll = readBuiltCssFiles(assetsDir, assetFiles).map((c) => c.content).join('\n');
      const katexBlocks = cssAll.match(/@font-face\s*\{[^}]*KaTeX_[^}]*\}/g) || [];
      const inlinedWoff2 = katexBlocks.filter((b) => /data:font\/woff2/i.test(b)).length;
      assert.equal(
        woff2Files.length + inlinedWoff2,
        20,
        `Total KaTeX woff2 fonts (emitted=${woff2Files.length} + inlined=${inlinedWoff2}) must equal 20`
      );
    }
  },
  {
    id: 'F1.5-T1-04',
    feature: 'F1.5',
    features: ['F1.5'],
    name: 'Built CSS KaTeX @font-face declarations reference woff2 exclusively with zero .woff/.ttf fallback URLs',
    run: async () => {
      const { assetsDir, assetFiles } = requireDistDir();
      const cssFiles = readBuiltCssFiles(assetsDir, assetFiles);
      assert.ok(cssFiles.length > 0, 'Expected at least one built CSS file in dist/assets/');
      const allCss = cssFiles.map((c) => c.content).join('\n');
      const katexBlocks = allCss.match(/@font-face\s*\{[^}]*KaTeX_[^}]*\}/g) || [];
      assert.equal(katexBlocks.length, 20, `Expected 20 KaTeX @font-face blocks in built CSS, found ${katexBlocks.length}`);
      for (const block of katexBlocks) {
        assert.match(block, /woff2/i, `KaTeX @font-face block missing woff2: ${block.slice(0, 140)}`);
        assert.ok(
          !/format\(\s*['"]?(?:woff|truetype)['"]?\s*\)/i.test(block),
          `KaTeX @font-face block still references woff/truetype: ${block.slice(0, 160)}`
        );
        assert.ok(
          !/KaTeX_[^)'"]*\.(?:woff(?!2)|ttf)/i.test(block),
          `KaTeX @font-face block still has .woff/.ttf URL: ${block.slice(0, 160)}`
        );
      }
    }
  },
  {
    id: 'F1.5-T1-05',
    feature: 'F1.5',
    features: ['F1.5'],
    name: 'Non-KaTeX .ttf fonts (Saira.ttf and codicon-*.ttf) remain intact in dist/ and referenced in built CSS',
    run: async () => {
      const { distDir, assetsDir, assetFiles } = requireDistDir();
      const srcSaira = path.join(REPO_ROOT, 'src', 'public', 'fonts', 'Saira.ttf');
      const distSaira = path.join(distDir, 'fonts', 'Saira.ttf');
      assert.ok(fs.existsSync(srcSaira), 'src/public/fonts/Saira.ttf must exist');
      assert.ok(fs.existsSync(distSaira), 'dist/fonts/Saira.ttf must exist');
      assert.ok(fs.statSync(distSaira).size > 400 * 1024, 'dist/fonts/Saira.ttf must be > 400 KB');

      const codicon = assetFiles.find((f) => /^codicon-.*\.ttf$/i.test(f));
      assert.ok(codicon, 'dist/assets/codicon-*.ttf must exist');
      assert.ok(fs.statSync(path.join(assetsDir, codicon)).size > 50 * 1024, 'codicon-*.ttf must be > 50 KB');

      const allCss = readBuiltCssFiles(assetsDir, assetFiles).map((c) => c.content).join('\n');
      assert.ok(allCss.includes('Saira.ttf'), 'Built CSS must still reference Saira.ttf');
      assert.ok(allCss.includes(codicon), `Built CSS must still reference ${codicon}`);
    }
  }
];

module.exports = {
  tier: 1,
  suite: 'part1-packaging',
  tests
};
