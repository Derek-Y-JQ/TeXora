'use strict';
/**
 * TeXora E2E Suite — Tier 2 (Boundary, Edge & Negative): Part 1 Packaging & Bundle Optimization
 *
 * Covers F1.1–F1.5 (5 tests each = 25 tests):
 * - F1.1: No leaks of screenshots/wallpapers/non-license docs, zero runtime refs, no stale globs
 * - F1.2: Reject underscore tags, ja-JP mismatch, bloat locales, malformed entries; verify electron-builder schema
 * - F1.3: Reject weak compression, omitted differentialPackage, non-ULFO DMG, platform overrides; verify build assets
 * - F1.4: Verify unrelated Monaco languages absent, no basic-languages imports, required APIs retained, dialogs contract, languageFor coverage
 * - F1.5: Direct Vite plugin transform edge cases, valid CSS syntax, font size budget, PDF.js licenses, KaTeX runtime render
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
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

function matchesBuildFiles(relPath, patterns) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  let included = false;
  for (const raw of patterns || []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('!')) {
      if (globToRegExp(trimmed.slice(1)).test(rel)) included = false;
    } else if (globToRegExp(trimmed).test(rel)) {
      included = true;
    }
  }
  return included;
}

function matchesExtraEntries(relPath, extras) {
  if (!Array.isArray(extras)) return false;
  const rel = String(relPath || '').replace(/\\/g, '/');
  for (const item of extras) {
    const from = typeof item === 'string' ? item : item?.from;
    if (!from) continue;
    const normFrom = String(from).replace(/\\/g, '/').replace(/\/+$/, '');
    if (rel === normFrom || rel.startsWith(normFrom + '/') || globToRegExp(normFrom).test(rel)) {
      return true;
    }
  }
  return false;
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

function walkCodeFiles(dirAbs, out = []) {
  if (!fs.existsSync(dirAbs)) return out;
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dirAbs, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'public' || ent.name === 'locales' || ent.name === 'node_modules') continue;
      walkCodeFiles(full, out);
    } else if (/\.(?:js|mjs|cjs|ts|html|css)$/i.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

const tests = [
  // =========================================================================
  // F1.1 — Boundary / Edge / Negative (5 Tier 2 tests)
  // =========================================================================
  {
    id: 'F1.1-T2-01',
    feature: 'F1.1',
    features: ['F1.1'],
    name: 'No docs/screenshots/*.png leak through build.files, extraResources, or extraFiles',
    run: async () => {
      const pkg = readPackageJson();
      const build = pkg.build || {};
      const screenshotDir = path.join(REPO_ROOT, 'docs', 'screenshots');
      const pngs = fs.existsSync(screenshotDir)
        ? fs.readdirSync(screenshotDir).filter((f) => /\.png$/i.test(f)).map((f) => `docs/screenshots/${f}`)
        : ['docs/screenshots/empty-state.png'];
      assert.ok(pngs.length > 0, 'Expected screenshot fixtures under docs/screenshots');

      for (const rel of pngs) {
        assert.ok(!matchesBuildFiles(rel, build.files), `Screenshot leaked via build.files: ${rel}`);
        assert.ok(!matchesExtraEntries(rel, build.extraResources), `Screenshot leaked via extraResources: ${rel}`);
        assert.ok(!matchesExtraEntries(rel, build.extraFiles), `Screenshot leaked via extraFiles: ${rel}`);
      }
    }
  },
  {
    id: 'F1.1-T2-02',
    feature: 'F1.1',
    features: ['F1.1'],
    name: 'Giant sample wallpaper (13 MB) and sample projects are excluded from all packaging config fields',
    run: async () => {
      const pkg = readPackageJson();
      const build = pkg.build || {};
      const forbidden = [
        'samples/demo/figures/【哲风壁纸】云彩-夜晚-夜景 (1).png',
        'samples/paper/main.tex',
        'samples/book/stochastic_analysis.tex'
      ];
      for (const rel of forbidden) {
        assert.ok(!matchesBuildFiles(rel, build.files), `Sample file leaked via build.files: ${rel}`);
        assert.ok(!matchesExtraEntries(rel, build.extraResources), `Sample file leaked via extraResources: ${rel}`);
        assert.ok(!matchesExtraEntries(rel, build.extraFiles), `Sample file leaked via extraFiles: ${rel}`);
      }
    }
  },
  {
    id: 'F1.1-T2-03',
    feature: 'F1.1',
    features: ['F1.1'],
    name: 'Non-license documentation files (docs/USER-GUIDE.md, docs/file-workflow.md) are excluded from build.files',
    run: async () => {
      const pkg = readPackageJson();
      const files = pkg.build?.files || [];
      for (const rel of ['docs/USER-GUIDE.md', 'docs/file-workflow.md', 'docs/random.png']) {
        assert.ok(
          !matchesBuildFiles(rel, files),
          `Non-license doc "${rel}" must NOT match build.files (scope should be narrow docs/licenses/**/*)`
        );
      }
    }
  },
  {
    id: 'F1.1-T2-04',
    feature: 'F1.1',
    features: ['F1.1'],
    name: 'Zero runtime code references in electron/ and src/ target docs/screenshots/ or samples/',
    run: async () => {
      const codeFiles = [
        ...walkCodeFiles(path.join(REPO_ROOT, 'electron')),
        ...walkCodeFiles(path.join(REPO_ROOT, 'src'))
      ];
      const refs = [];
      for (const file of codeFiles) {
        const raw = fs.readFileSync(file, 'utf8');
        // Remove comments and external https:// URLs before scanning for local path refs
        const cleaned = raw
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '')
          .replace(/https?:\/\/[^\s'"`)]+/gi, '');
        if (/['"`][^'"`]*(?:docs\/screenshots|(?:\b|\.\.\/|\.\/)samples\/)[^'"`]*['"`]/i.test(cleaned)) {
          refs.push(path.relative(REPO_ROOT, file));
        }
      }
      assert.deepEqual(refs, [], `Unexpected runtime references to excluded docs/screenshots or samples/ in: ${JSON.stringify(refs)}`);
    }
  },
  {
    id: 'F1.1-T2-05',
    feature: 'F1.1',
    features: ['F1.1'],
    name: 'build.files has no duplicate entries, no empty strings, and no orphaned negation patterns',
    run: async () => {
      const pkg = readPackageJson();
      const files = pkg.build?.files;
      assert.ok(Array.isArray(files), 'build.files must be an array');
      const seen = new Set();
      const positives = [];
      for (const entry of files) {
        assert.ok(typeof entry === 'string' && entry.trim().length > 0, `Invalid build.files entry: ${JSON.stringify(entry)}`);
        assert.equal(entry, entry.trim(), `build.files entry has extraneous whitespace: ${JSON.stringify(entry)}`);
        assert.ok(!seen.has(entry), `Duplicate build.files entry: ${entry}`);
        seen.add(entry);
        if (!entry.startsWith('!')) {
          positives.push(entry);
        } else {
          // Verify any negation pattern actually corresponds to a prior positive root prefix
          const negPrefix = entry.slice(1).split('/')[0];
          const hasPositive = positives.some((p) => p === '**/*' || p.split('/')[0] === negPrefix);
          assert.ok(hasPositive, `Orphaned negation pattern "${entry}" with no prior matching positive include`);
        }
      }
    }
  },

  // =========================================================================
  // F1.2 — Boundary / Edge / Negative (5 Tier 2 tests)
  // =========================================================================
  {
    id: 'F1.2-T2-01',
    feature: 'F1.2',
    features: ['F1.2'],
    name: 'Reject underscore-formatted locale tags (e.g. zh_CN, en_US) in build.electronLanguages',
    run: async () => {
      const pkg = readPackageJson();
      const langs = pkg.build?.electronLanguages || [];
      assert.ok(langs.length > 0, 'build.electronLanguages must be configured');
      const bad = langs.filter((l) => String(l).includes('_'));
      assert.deepEqual(bad, [], `Underscore locale tags silently fail in electron-builder: ${JSON.stringify(bad)}`);
    }
  },
  {
    id: 'F1.2-T2-02',
    feature: 'F1.2',
    features: ['F1.2'],
    name: 'Japanese locale uses Chromium "ja" (not solely "ja-JP") for ja.pak / ja.lproj matching',
    run: async () => {
      const pkg = readPackageJson();
      const langs = pkg.build?.electronLanguages || [];
      assert.ok(langs.includes('ja'), `build.electronLanguages must contain "ja" (not solely "ja-JP"): ${JSON.stringify(langs)}`);
      assert.ok(!langs.includes('ja-JP'), `Avoid non-Chromium "ja-JP" in build.electronLanguages: ${JSON.stringify(langs)}`);
    }
  },
  {
    id: 'F1.2-T2-03',
    feature: 'F1.2',
    features: ['F1.2'],
    name: 'Unrelated Chromium bloat locales (fr, de, es, ru, ar, hi, pt-BR, ko, tr, pl) are excluded',
    run: async () => {
      const pkg = readPackageJson();
      const langs = new Set((pkg.build?.electronLanguages || []).map((l) => String(l).toLowerCase()));
      assert.ok(langs.size > 0, 'build.electronLanguages must be configured');
      const bloat = ['fr', 'de', 'es', 'ru', 'ar', 'hi', 'pt-br', 'ko', 'tr', 'pl', 'it', 'nl', 'vi'];
      const leaked = bloat.filter((b) => langs.has(b));
      assert.deepEqual(leaked, [], `Unrelated Chromium locales must be pruned: ${JSON.stringify(leaked)}`);
    }
  },
  {
    id: 'F1.2-T2-04',
    feature: 'F1.2',
    features: ['F1.2'],
    name: 'build.electronLanguages contains no empty, non-string, whitespace-padded, or case-duplicate entries',
    run: async () => {
      const pkg = readPackageJson();
      const langs = pkg.build?.electronLanguages;
      assert.ok(Array.isArray(langs) && langs.length > 0, 'build.electronLanguages must be a non-empty array');
      const seenLower = new Set();
      for (const item of langs) {
        assert.equal(typeof item, 'string', `electronLanguages entry must be string, got ${typeof item}`);
        assert.ok(item.length > 0 && item === item.trim(), `Malformed locale entry: ${JSON.stringify(item)}`);
        const low = item.toLowerCase();
        assert.ok(!seenLower.has(low), `Case-insensitive duplicate locale entry: ${item}`);
        seenLower.add(low);
      }
    }
  },
  {
    id: 'F1.2-T2-05',
    feature: 'F1.2',
    features: ['F1.2'],
    name: 'Installed electron-builder (app-builder-lib) schema accepts electronLanguages, compression, nsis.differentialPackage, and dmg.format',
    run: async () => {
      const schemaPath = path.join(REPO_ROOT, 'node_modules', 'app-builder-lib', 'scheme.json');
      assert.ok(
        fs.existsSync(schemaPath),
        `electron-builder schema not found at ${schemaPath} (run "npm ci" first)`
      );
      const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
      const pkg = readPackageJson();
      const confProps = schema.definitions?.Configuration?.properties || schema.properties || {};
      assert.ok(confProps.electronLanguages, 'app-builder-lib schema must define electronLanguages');
      assert.ok(confProps.compression, 'app-builder-lib schema must define compression');

      const dmgFormatEnum = schema.definitions?.DmgOptions?.properties?.format?.enum || [];
      assert.ok(
        dmgFormatEnum.includes(pkg.build?.dmg?.format),
        `build.dmg.format "${pkg.build?.dmg?.format}" not in app-builder-lib enum ${JSON.stringify(dmgFormatEnum)}`
      );

      const diffPkgEnum = schema.definitions?.NsisOptions?.properties?.differentialPackage?.enum || [];
      assert.ok(
        diffPkgEnum.includes(pkg.build?.nsis?.differentialPackage),
        `build.nsis.differentialPackage "${pkg.build?.nsis?.differentialPackage}" not in app-builder-lib enum ${JSON.stringify(diffPkgEnum)}`
      );
    }
  },

  // =========================================================================
  // F1.3 — Boundary / Edge / Negative (5 Tier 2 tests)
  // =========================================================================
  {
    id: 'F1.3-T2-01',
    feature: 'F1.3',
    features: ['F1.3'],
    name: 'Reject weak or mis-cased build.compression values (store, normal, undefined, MAXIMUM)',
    run: async () => {
      const pkg = readPackageJson();
      const comp = pkg.build?.compression;
      assert.ok(
        !['store', 'normal', 'MAXIMUM', '', undefined, null].includes(comp),
        `build.compression must not be weak/malformed, got ${JSON.stringify(comp)}`
      );
      assert.strictEqual(comp, 'maximum');
    }
  },
  {
    id: 'F1.3-T2-02',
    feature: 'F1.3',
    features: ['F1.3'],
    name: 'build.nsis.differentialPackage is an explicit own property set strictly to false (not omitted/truthy)',
    run: async () => {
      const pkg = readPackageJson();
      const nsis = pkg.build?.nsis;
      assert.ok(nsis && typeof nsis === 'object', 'build.nsis object must exist');
      assert.ok(
        Object.prototype.hasOwnProperty.call(nsis, 'differentialPackage'),
        'build.nsis.differentialPackage must be explicitly declared (omission defaults to true in electron-builder 26.18.0)'
      );
      assert.strictEqual(nsis.differentialPackage, false);
    }
  },
  {
    id: 'F1.3-T2-03',
    feature: 'F1.3',
    features: ['F1.3'],
    name: 'Reject non-LZFSE macOS DMG formats (UDZO, UDBZ, UDRW, UDRO, UDCO)',
    run: async () => {
      const pkg = readPackageJson();
      const fmt = pkg.build?.dmg?.format;
      assert.ok(
        !['UDZO', 'UDBZ', 'UDRW', 'UDRO', 'UDCO', undefined, null, ''].includes(fmt),
        `build.dmg.format must not use weaker format ${JSON.stringify(fmt)}`
      );
      assert.strictEqual(fmt, 'ULFO');
    }
  },
  {
    id: 'F1.3-T2-04',
    feature: 'F1.3',
    features: ['F1.3'],
    name: 'Platform-specific win/mac blocks do not override top-level maximum compression',
    run: async () => {
      const pkg = readPackageJson();
      const winComp = pkg.build?.win?.compression;
      const macComp = pkg.build?.mac?.compression;
      assert.ok(winComp === undefined || winComp === 'maximum', `build.win.compression must not weaken compression: ${winComp}`);
      assert.ok(macComp === undefined || macComp === 'maximum', `build.mac.compression must not weaken compression: ${macComp}`);
    }
  },
  {
    id: 'F1.3-T2-05',
    feature: 'F1.3',
    features: ['F1.3'],
    name: 'Installer script, icons, and legal assets referenced by package.json build config exist on disk',
    run: async () => {
      const pkg = readPackageJson();
      const refs = [
        pkg.build?.nsis?.include,
        pkg.build?.win?.icon,
        pkg.build?.mac?.icon,
        'LICENSE',
        'THIRD_PARTY_NOTICES.md'
      ].filter(Boolean);
      assert.ok(refs.length >= 5, 'Expected all packaging asset references');
      for (const rel of refs) {
        const full = path.join(REPO_ROOT, rel);
        assert.ok(fs.existsSync(full), `Referenced packaging asset missing on disk: ${rel}`);
        assert.ok(fs.statSync(full).size > 0, `Referenced packaging asset is empty: ${rel}`);
      }
    }
  },

  // =========================================================================
  // F1.4 — Boundary / Edge / Negative (5 Tier 2 tests)
  // =========================================================================
  {
    id: 'F1.4-T2-01',
    feature: 'F1.4',
    features: ['F1.4'],
    name: 'Unrelated Monaco basic-languages and language services are absent from built dist/assets/*.js',
    run: async () => {
      const { assetsDir, assetFiles } = requireDistDir();
      const jsFiles = assetFiles.filter((f) => f.endsWith('.js'));
      assert.ok(jsFiles.length > 0, 'Expected JS chunks in dist/assets/');
      const combined = jsFiles.map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8')).join('\n');

      const forbiddenSignatures = [
        'vs/basic-languages/python',
        'vs/basic-languages/sql',
        'vs/basic-languages/powershell',
        'vs/basic-languages/dockerfile',
        'vs/basic-languages/cpp',
        'vs/basic-languages/java',
        'vs/basic-languages/csharp',
        'vs/basic-languages/rust',
        'vs/basic-languages/go',
        'vs/basic-languages/ruby',
        'vs/basic-languages/php',
        'vs/basic-languages/yaml',
        'vs/basic-languages/xml',
        'vs/language/typescript',
        'vs/language/css',
        'vs/language/html',
        'vs/language/json',
        'pascaligo',
        'qsharp',
        'sparql',
        'freemarker2',
        'msdax',
        'postiats',
        'systemverilog'
      ];
      const found = forbiddenSignatures.filter((sig) => combined.includes(sig));
      assert.deepEqual(
        found,
        [],
        `Unrelated Monaco language packages/services leaked into built dist/assets/*.js: ${JSON.stringify(found)}`
      );
    }
  },
  {
    id: 'F1.4-T2-02',
    feature: 'F1.4',
    features: ['F1.4'],
    name: 'No file under src/ imports monaco-editor basic-languages or built-in language services',
    run: async () => {
      const files = walkCodeFiles(path.join(REPO_ROOT, 'src')).filter((f) => /\.(?:js|mjs|ts)$/i.test(f));
      const offenders = [];
      for (const file of files) {
        const cleaned = fs.readFileSync(file, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '');
        if (/monaco-editor\/esm\/vs\/(?:basic-languages|language)\//.test(cleaned)) {
          offenders.push(path.relative(REPO_ROOT, file));
        }
      }
      assert.deepEqual(offenders, [], `Unexpected Monaco basic-languages/language imports in: ${JSON.stringify(offenders)}`);
    }
  },
  {
    id: 'F1.4-T2-03',
    feature: 'F1.4',
    features: ['F1.4'],
    name: 'Required runtime Monaco APIs and actions survive Vite tree-shaking in dist/assets/monaco-*.js',
    run: async () => {
      const { assetsDir, assetFiles } = requireDistDir();
      const monacoJs = assetFiles.find((f) => /^monaco-.*\.js$/.test(f));
      assert.ok(monacoJs, 'Missing monaco-*.js in dist/assets/');
      const src = fs.readFileSync(path.join(assetsDir, monacoJs), 'utf8');
      const requiredSymbols = [
        'createDiffEditor',
        'defineTheme',
        'setModelMarkers',
        'registerCompletionItemProvider',
        'registerHoverProvider',
        'registerFoldingRangeProvider',
        'editor.action.triggerSuggest',
        'editor.action.selectAll'
      ];
      const missing = requiredSymbols.filter((sym) => !src.includes(sym));
      assert.deepEqual(missing, [], `Tree-shaking dropped required Monaco APIs/actions: ${JSON.stringify(missing)}`);
    }
  },
  {
    id: 'F1.4-T2-04',
    feature: 'F1.4',
    features: ['F1.4'],
    name: 'dialogs.js diff viewer contract preserved and dist/index.html wires built index & monaco chunks',
    run: async () => {
      const { distDir, assetFiles } = requireDistDir();
      const dialogsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'js', 'dialogs.js'), 'utf8');
      assert.match(
        dialogsSrc,
        /import\s*\{[^}]*\bmonaco\b[^}]*\}\s*from\s*['"]\.\/(?:editor|monaco)\.js['"]/,
        'src/js/dialogs.js must import monaco from ./editor.js or ./monaco.js'
      );
      assert.match(dialogsSrc, /monaco\.editor\.createDiffEditor\b/, 'src/js/dialogs.js must call monaco.editor.createDiffEditor');

      const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const indexJs = assetFiles.find((f) => /^index-.*\.js$/.test(f));
      const monacoJs = assetFiles.find((f) => /^monaco-.*\.js$/.test(f));
      assert.ok(indexJs && indexHtml.includes(indexJs), `dist/index.html must reference built ${indexJs}`);
      assert.ok(monacoJs && indexHtml.includes(monacoJs), `dist/index.html must modulepreload/reference built ${monacoJs}`);
    }
  },
  {
    id: 'F1.4-T2-05',
    feature: 'F1.4',
    features: ['F1.4'],
    name: 'Custom Monaco languages registered by editor.js cover every language returned by languageFor()',
    run: async () => {
      const editorSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'js', 'editor.js'), 'utf8');
      const registered = new Set();
      const regRe = /monaco\.languages\.register\(\s*\{\s*id:\s*['"]([^'"]+)['"]/g;
      let m;
      while ((m = regRe.exec(editorSrc))) registered.add(m[1]);
      for (const lang of ['latex', 'bibtex', 'markdown', 'latex-config']) {
        assert.ok(registered.has(lang), `Expected custom Monaco language "${lang}" to be registered in editor.js`);
      }
      // Verify languageFor() only returns custom registered languages or built-in plaintext
      const langForMatch = editorSrc.match(/languageFor\s*\([^)]*\)\s*\{([\s\S]*?)\n  \}/);
      assert.ok(langForMatch, 'Could not locate languageFor() method in src/js/editor.js');
      const returned = [];
      const retRe = /return\s+['"]([^'"]+)['"]/g;
      while ((m = retRe.exec(langForMatch[1]))) returned.push(m[1]);
      assert.ok(returned.length >= 4, `Expected >= 4 return paths in languageFor(), found ${JSON.stringify(returned)}`);
      for (const id of returned) {
        assert.ok(
          id === 'plaintext' || registered.has(id),
          `languageFor() returns unregistered language "${id}" (would fail without full editor.main)`
        );
      }
    }
  },

  // =========================================================================
  // F1.5 — Boundary / Edge / Negative (5 Tier 2 tests)
  // =========================================================================
  {
    id: 'F1.5-T2-01',
    feature: 'F1.5',
    features: ['F1.5'],
    name: 'Vite enforce:"pre" plugin strips .woff/.ttf for POSIX/Windows/query KaTeX CSS IDs and leaves non-KaTeX CSS untouched',
    run: async () => {
      const viteCfgUrl = pathToFileURL(path.join(REPO_ROOT, 'vite.config.js')).href;
      const mod = await import(viteCfgUrl);
      const cfg = mod.default;
      const plugins = Array.isArray(cfg?.plugins) ? cfg.plugins.flat() : [];
      const katexPlugin = plugins.find((p) => p && p.enforce === 'pre' && typeof p.transform === 'function');
      assert.ok(katexPlugin, 'vite.config.js must include an enforce:"pre" plugin with transform() hook');

      const sampleKatexCss =
        '@font-face{font-family:KaTeX_Main;src:url(fonts/KaTeX_Main-Regular.woff2) format("woff2"),url(fonts/KaTeX_Main-Regular.woff) format("woff"),url(fonts/KaTeX_Main-Regular.ttf) format("truetype")}';

      const katexIds = [
        '/repo/node_modules/katex/dist/katex.min.css',
        'C:\\repo\\node_modules\\katex\\dist\\katex.css',
        '/repo/node_modules/katex/dist/katex.min.css?inline'
      ];
      for (const id of katexIds) {
        const res = katexPlugin.transform(sampleKatexCss, id);
        const out = typeof res === 'string' ? res : res?.code;
        assert.ok(typeof out === 'string', `Plugin must transform KaTeX CSS for id=${id}`);
        assert.ok(out.includes('KaTeX_Main-Regular.woff2'), `Must preserve woff2 for id=${id}`);
        assert.ok(!/\.woff['")]/i.test(out) && !/\.ttf/i.test(out), `Must strip .woff and .ttf for id=${id}; got: ${out}`);
        assert.ok(!/format\(\s*['"]?(?:woff|truetype)['"]?\s*\)/i.test(out), `Must strip woff/truetype format() for id=${id}`);
      }

      // Non-KaTeX CSS with Saira.ttf and codicon.ttf MUST be untouched
      const sairaCss = `@font-face{font-family:'Saira';src:url('/fonts/Saira.ttf') format('truetype');}`;
      const codiconCss = `@font-face{font-family:'codicon';src:url('./codicon.ttf') format('truetype');}`;
      assert.equal(katexPlugin.transform(sairaCss, '/repo/src/styles/endfield.css'), null, 'Non-KaTeX CSS (Saira.ttf) must not be modified');
      assert.equal(katexPlugin.transform(codiconCss, '/repo/node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css'), null, 'Non-KaTeX CSS (codicon.ttf) must not be modified');
    }
  },
  {
    id: 'F1.5-T2-02',
    feature: 'F1.5',
    features: ['F1.5'],
    name: 'Built KaTeX @font-face CSS has strictly valid src: declarations (no dangling commas or empty src)',
    run: async () => {
      const { assetsDir, assetFiles } = requireDistDir();
      const allCss = assetFiles
        .filter((f) => f.endsWith('.css'))
        .map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8'))
        .join('\n');
      const blocks = allCss.match(/@font-face\s*\{[^}]*KaTeX_[^}]*\}/g) || [];
      assert.equal(blocks.length, 20, `Expected 20 KaTeX @font-face blocks, got ${blocks.length}`);
      for (const b of blocks) {
        const srcMatch = b.match(/src\s*:\s*((?:[^;()}]|\([^)]*\))+)/i);
        assert.ok(srcMatch && srcMatch[1].trim().length > 0, `Empty/missing src in KaTeX @font-face: ${b}`);
        const srcVal = srcMatch[1].trim();
        assert.ok(!srcVal.endsWith(','), `Dangling trailing comma in KaTeX @font-face src: ${srcVal}`);
        assert.ok(!srcVal.startsWith(','), `Leading comma in KaTeX @font-face src: ${srcVal}`);
        assert.match(srcVal, /format\(\s*['"]?woff2['"]?\s*\)/i, `KaTeX src must declare format(woff2): ${srcVal}`);
      }
    }
  },
  {
    id: 'F1.5-T2-03',
    feature: 'F1.5',
    features: ['F1.5'],
    name: 'Total size of emitted KaTeX_* font files in dist/assets/ is strictly < 400 KB (down from ~1.4 MB)',
    run: async () => {
      const { assetsDir, assetFiles } = requireDistDir();
      const katexAssets = assetFiles.filter((f) => /^KaTeX_/i.test(f));
      assert.ok(katexAssets.length >= 19, `Expected >= 19 KaTeX_* font files in dist/assets/, found ${katexAssets.length}`);
      const totalBytes = katexAssets.reduce((sum, f) => sum + fs.statSync(path.join(assetsDir, f)).size, 0);
      assert.ok(
        totalBytes < 400 * 1024,
        `Total emitted KaTeX font size (${totalBytes} bytes) must be < 400 KB (woff+ttf baseline was ~1.4 MB)`
      );
    }
  },
  {
    id: 'F1.5-T2-04',
    feature: 'F1.5',
    features: ['F1.5'],
    name: 'All 6 PDF.js WASM license files are preserved in both src/public/pdfjs/wasm/ and dist/pdfjs/wasm/',
    run: async () => {
      const { distDir } = requireDistDir();
      const licenses = [
        'LICENSE_OPENJPEG',
        'LICENSE_JBIG2',
        'LICENSE_QCMS',
        'LICENSE_PDFJS_OPENJPEG',
        'LICENSE_PDFJS_JBIG2',
        'LICENSE_PDFJS_QCMS'
      ];
      for (const lic of licenses) {
        const srcPath = path.join(REPO_ROOT, 'src', 'public', 'pdfjs', 'wasm', lic);
        const distPath = path.join(distDir, 'pdfjs', 'wasm', lic);
        assert.ok(fs.existsSync(srcPath), `Missing source license file: ${srcPath}`);
        assert.ok(fs.existsSync(distPath), `Missing built license file: ${distPath}`);
        assert.ok(fs.statSync(distPath).size > 0, `Built license file is empty: ${distPath}`);
      }
    }
  },
  {
    id: 'F1.5-T2-05',
    feature: 'F1.5',
    features: ['F1.5'],
    name: 'KaTeX runtime renders LaTeX formulas cleanly without error',
    run: async () => {
      const katexPath = path.join(REPO_ROOT, 'node_modules', 'katex');
      assert.ok(fs.existsSync(katexPath), `node_modules/katex not installed at ${katexPath} (run "npm ci")`);
      const katex = require(katexPath);
      const html = katex.renderToString('\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}', {
        throwOnError: true
      });
      assert.ok(typeof html === 'string' && html.includes('class="katex"'), 'KaTeX renderToString must produce valid .katex HTML');
    }
  }
];

module.exports = {
  tier: 2,
  suite: 'part1-packaging',
  tests
};
