'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
const { minimatch } = require('minimatch');
const { validateConfiguration, getConfig } = require('app-builder-lib/out/util/config/config');

const ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, skipDirs = new Set()) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (skipDirs.has(full)) continue;
      out.push(...walkFiles(full, skipDirs));
    } else {
      out.push(full);
    }
  }
  return out;
}

function resolveBundleDir() {
  const distDir = path.join(ROOT, 'dist');
  if (
    !process.env.TEXORA_FORCE_TEMP_BUILD &&
    fs.existsSync(path.join(distDir, 'index.html')) &&
    fs.existsSync(path.join(distDir, 'assets'))
  ) {
    return { dir: distDir, isTemp: false, cleanup: () => {} };
  }

  const tmpBase = path.join(ROOT, '.tmp', 'tests');
  fs.mkdirSync(tmpBase, { recursive: true });
  const tmpDist = fs.mkdtempSync(path.join(tmpBase, 'packaging-dist-'));
  const buildRes = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'build.cjs'), '--outDir', tmpDist, '--emptyOutDir'],
    { cwd: ROOT, encoding: 'utf8', timeout: 120000 }
  );
  if (buildRes.status !== 0) {
    fs.rmSync(tmpDist, { recursive: true, force: true });
    assert.fail(
      `vite build into temp outDir failed (exit ${buildRes.status}):\n${buildRes.stdout}\n${buildRes.stderr}`
    );
  }
  return {
    dir: tmpDist,
    isTemp: true,
    cleanup: () => fs.rmSync(tmpDist, { recursive: true, force: true })
  };
}

function matchesAnyBuildFile(relPath, patterns) {
  let matched = false;
  for (const pat of patterns) {
    if (pat.startsWith('!')) {
      if (minimatch(relPath, pat.slice(1), { dot: true })) matched = false;
    } else if (minimatch(relPath, pat, { dot: true })) {
      matched = true;
    }
  }
  return matched;
}

async function testF11BuildFiles(pkg) {
  const files = pkg.build?.files;
  assert.ok(Array.isArray(files), 'package.json build.files must be an array');

  const requiredEntries = [
    'dist/**/*',
    'electron/**/*',
    'package.json',
    'README.md',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
    'docs/licenses/**/*',
    'skills/**/*',
    'build/icon.ico',
    'build/icon.png'
  ];
  for (const entry of requiredEntries) {
    assert.ok(files.includes(entry), `build.files missing required entry: ${entry}`);
  }

  assert.ok(!files.includes('docs/**/*'), 'build.files must not include docs/**/*');
  assert.ok(!files.includes('samples/**/*'), 'build.files must not include samples/**/*');
  for (const entry of files) {
    assert.doesNotMatch(entry, /^!?samples(\/|$)/, `build.files must not contain samples glob: ${entry}`);
    assert.doesNotMatch(entry, /^docs\/(?:\*+|screenshots)/, `build.files must not package docs screenshots: ${entry}`);
  }

  const mustMatch = [
    'docs/licenses/KaTeX-LICENSE.txt',
    'docs/licenses/adm-zip-LICENSE.txt',
    'docs/licenses/Lucide-LICENSE.txt',
    'skills/lieflat-less-ai-tone.md',
    'dist/index.html',
    'electron/main.js',
    'build/icon.ico',
    'build/icon.png'
  ];
  for (const rel of mustMatch) {
    assert.equal(matchesAnyBuildFile(rel, files), true, `build.files must match ${rel}`);
  }

  const mustNotMatch = [
    'docs/screenshots/hero.png',
    'docs/USER-GUIDE.md',
    'docs/file-workflow.md',
    'samples/demo/main.tex',
    'samples/demo/figures/bg.png',
    'samples/paper/main.tex'
  ];
  for (const rel of mustNotMatch) {
    assert.equal(matchesAnyBuildFile(rel, files), false, `build.files must NOT match ${rel}`);
  }

  // Real on-disk runtime/license assets must exist (and repo samples stay intact for dev tests)
  for (const rel of [
    'docs/licenses/adm-zip-LICENSE.txt',
    'docs/licenses/KaTeX-LICENSE.txt',
    'docs/licenses/Lucide-LICENSE.txt',
    'skills/lieflat-less-ai-tone.md',
    'build/icon.ico',
    'build/icon.png',
    'samples/demo/main.tex'
  ]) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `Expected file to exist on disk: ${rel}`);
    assert.ok(fs.statSync(abs).size > 0, `Expected non-empty file on disk: ${rel}`);
  }
}

async function testF12ElectronLanguages(pkg) {
  const langs = pkg.build?.electronLanguages;
  assert.ok(Array.isArray(langs) && langs.length > 0, 'build.electronLanguages must be a non-empty array');
  assert.equal(new Set(langs).size, langs.length, 'build.electronLanguages must not contain duplicates');
  assert.deepEqual([...langs].sort(), ['en-US', 'ja', 'zh-CN', 'zh-TW']);

  // Verify every TeXora UI locale is covered by electronLanguages
  const localeFiles = fs
    .readdirSync(path.join(ROOT, 'electron', 'locales'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.replace(/\.json$/, ''));
  const uiLocales = ['zh-CN', ...localeFiles];
  const norm = (s) => s.trim().toLowerCase().replace(/_/g, '-');
  const matchesLocale = (wanted, uiLocale) => {
    const w = norm(wanted);
    const l = norm(uiLocale);
    return w === l || l.startsWith(`${w}-`) || w.startsWith(`${l}-`);
  };
  for (const uiLocale of uiLocales) {
    assert.ok(
      langs.some((wanted) => matchesLocale(wanted, uiLocale)),
      `UI locale "${uiLocale}" is not covered by build.electronLanguages: ${JSON.stringify(langs)}`
    );
  }
}

async function testF13CompressionAndSchema(pkg) {
  assert.equal(pkg.build?.compression, 'maximum', 'build.compression must be "maximum"');
  assert.equal(pkg.build?.nsis?.differentialPackage, false, 'build.nsis.differentialPackage must be false');
  assert.equal(pkg.build?.dmg?.format, 'ULFO', 'build.dmg.format must be "ULFO"');

  // Validate raw package.json build config against real electron-builder / app-builder-lib schema
  await validateConfiguration(structuredClone(pkg.build), { isEnabled: false });

  // Validate merged config matching scripts/package-release.cjs overlay
  const releaseOverlay = {
    forceCodeSigning: true,
    mac: { hardenedRuntime: true, notarize: false },
    dmg: { sign: true }
  };
  const merged = await getConfig(ROOT, null, structuredClone(releaseOverlay));
  await validateConfiguration(structuredClone(merged), { isEnabled: false });
  assert.equal(merged.compression, 'maximum');
  assert.equal(merged.nsis.differentialPackage, false);
  assert.equal(merged.dmg.format, 'ULFO');
  assert.equal(merged.dmg.sign, true);
  assert.equal(merged.mac.hardenedRuntime, true);

  // Negative schema test: ULMO is not supported by electron-builder@26.18.0 and must be rejected
  const invalid = structuredClone(pkg.build);
  invalid.dmg = { format: 'ULMO' };
  await assert.rejects(
    () => validateConfiguration(invalid, { isEnabled: false }),
    /Invalid configuration|ULMO|format/i,
    'validateConfiguration must reject unsupported dmg.format "ULMO"'
  );
}

async function testPackagingHooks(pkg) {
  const { resolveFunction } = require('app-builder-lib/out/util/resolve');
  const hooks = {};
  for (const name of ['afterPack', 'artifactBuildCompleted']) {
    hooks[name] = await resolveFunction(undefined, pkg.build[name], name, ROOT);
    assert.equal(typeof hooks[name], 'function', `build.${name} must resolve to a hook`);
  }
  const base = path.join(ROOT, '.tmp', 'tests');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'packaging-hooks-'));
  try {
    const libraries = ['d3dcompiler_47.dll', 'dxcompiler.dll', 'dxil.dll', 'libGLESv2.dll', 'vk_swiftshader.dll'];
    for (const name of libraries) fs.writeFileSync(path.join(dir, name), name);
    await hooks.afterPack({ electronPlatformName: 'darwin', appOutDir: dir });
    assert.deepEqual(fs.readdirSync(dir).sort(), libraries, 'only Windows packages may lose libraries');
    await hooks.afterPack({ electronPlatformName: 'win32', appOutDir: dir });
    assert.deepEqual(fs.readdirSync(dir).sort(), ['d3dcompiler_47.dll', 'libGLESv2.dll', 'vk_swiftshader.dll']);

    const file = path.join(dir, 'TeXora.dmg');
    for (const sign of [undefined, true]) {
      fs.writeFileSync(file, 'lzfse');
      const signed = [];
      const run = (command, args) => {
        assert.equal(command, 'hdiutil');
        assert.equal(args[args.indexOf('-format') + 1], 'ULMO');
        fs.writeFileSync(args[args.indexOf('-o') + 1], 'lzma');
      };
      // The signature must cover the converted image, not the one that electron-builder wrote.
      const target = { options: { sign }, signDmg: async (p) => signed.push(fs.readFileSync(p, 'utf8')) };
      await hooks.artifactBuildCompleted({ file, target }, run);
      assert.equal(fs.readFileSync(file, 'utf8'), 'lzma');
      assert.deepEqual(signed, sign ? ['lzma'] : []);
      assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.dmg')), ['TeXora.dmg']);
    }
    const exe = path.join(dir, 'TeXora.exe');
    await hooks.artifactBuildCompleted({ file: exe, target: {} }, () => assert.fail('installers must be left alone'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // The hook calls this electron-builder method, so an upgrade that renames it has to fail here.
  assert.equal(typeof require('dmg-builder').DmgTarget.prototype.signDmg, 'function');
}

async function testF14MonacoSourceAndBundle(bundleDir) {
  // 1. Repo-wide static scan under src/ (skipping src/public/)
  const srcFiles = walkFiles(path.join(ROOT, 'src'), new Set([path.join(ROOT, 'src', 'public')]))
    .filter((f) => /\.(?:js|mjs|cjs|ts|html)$/.test(f));
  for (const file of srcFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      content,
      /editor\.main\b/,
      `Found forbidden editor.main reference in ${path.relative(ROOT, file)}`
    );
  }

  // 2. src/js/monaco.js contract checks
  const monacoEntryPath = path.join(ROOT, 'src', 'js', 'monaco.js');
  assert.ok(fs.existsSync(monacoEntryPath), 'src/js/monaco.js must exist');
  const monacoSrc = fs.readFileSync(monacoEntryPath, 'utf8');

  const requiredSpecifiers = [
    'vs/editor/editor.worker?worker',
    'vs/editor/editor.api',
    'vs/editor/browser/coreCommands',
    'vs/editor/browser/widget/codeEditor/codeEditorWidget',
    'vs/editor/browser/widget/diffEditor/diffEditor.contribution',
    'vs/base/browser/ui/codicons/codicon/codicon.css',
    'vs/base/browser/ui/codicons/codicon/codicon-modifiers.css',
    'vs/editor/common/standaloneStrings',
    'vs/editor/contrib/suggest/browser/suggestController',
    'vs/editor/contrib/snippet/browser/snippetController2',
    'vs/editor/contrib/folding/browser/folding',
    'vs/editor/contrib/comment/browser/comment',
    'vs/editor/contrib/linesOperations/browser/linesOperations',
    'vs/editor/standalone/browser/quickAccess/standaloneGotoLineQuickAccess',
    'vs/editor/contrib/hover/browser/hoverContribution',
    'vs/editor/contrib/gotoError/browser/gotoError',
    'vs/editor/contrib/bracketMatching/browser/bracketMatching',
    'vs/editor/contrib/clipboard/browser/clipboard',
    'vs/editor/contrib/multicursor/browser/multicursor',
    'vs/editor/contrib/wordHighlighter/browser/wordHighlighter',
    'vs/editor/contrib/links/browser/links',
    'vs/editor/contrib/fontZoom/browser/fontZoom',
    'vs/editor/contrib/indentation/browser/indentation',
    'vs/editor/contrib/wordOperations/browser/wordOperations',
    'vs/editor/contrib/wordPartOperations/browser/wordPartOperations',
    'vs/editor/contrib/lineSelection/browser/lineSelection',
    'vs/editor/contrib/smartSelect/browser/smartSelect',
    'vs/editor/contrib/cursorUndo/browser/cursorUndo',
    'vs/editor/contrib/caretOperations/browser/caretOperations',
    'vs/editor/contrib/caretOperations/browser/transpose',
    'vs/editor/contrib/dnd/browser/dnd',
    'vs/editor/contrib/longLinesHelper/browser/longLinesHelper',
    'vs/editor/contrib/middleScroll/browser/middleScroll.contribution',
    'vs/editor/contrib/readOnlyMessage/browser/contribution',
    'vs/editor/contrib/tokenization/browser/tokenization'
  ];
  for (const spec of requiredSpecifiers) {
    assert.ok(monacoSrc.includes(spec), `src/js/monaco.js missing required import: ${spec}`);
  }
  assert.ok(
    !monacoSrc.includes('features/suggest/register'),
    'src/js/monaco.js must import suggestController directly, NOT features/suggest/register'
  );
  assert.match(monacoSrc, /MonacoEnvironment\s*=/, 'src/js/monaco.js must configure MonacoEnvironment');

  // Verify every monaco-editor/esm/* specifier in src/js/monaco.js resolves on disk
  const monacoEsmRoot = path.join(ROOT, 'node_modules', 'monaco-editor', 'esm');
  const importMatches = [...monacoSrc.matchAll(/['"]monaco-editor\/esm\/([^'"]+)['"]/g)];
  assert.ok(importMatches.length >= 30, `Expected >=30 monaco-editor/esm imports, got ${importMatches.length}`);
  for (const m of importMatches) {
    const relNoQuery = m[1].split('?')[0];
    const exactPath = path.join(monacoEsmRoot, relNoQuery);
    const jsPath = exactPath + '.js';
    assert.ok(
      fs.existsSync(exactPath) || fs.existsSync(jsPath),
      `Unresolved monaco-editor/esm import in src/js/monaco.js: ${m[1]}`
    );
  }

  // 3. Consumer wiring checks
  const editorSrc = fs.readFileSync(path.join(ROOT, 'src', 'js', 'editor.js'), 'utf8');
  const themesSrc = fs.readFileSync(path.join(ROOT, 'src', 'js', 'editor-themes.js'), 'utf8');
  assert.match(editorSrc, /from\s+['"]\.\/monaco\.js['"]/, 'src/js/editor.js must import ./monaco.js');
  assert.doesNotMatch(editorSrc, /editor\.main/, 'src/js/editor.js must not reference editor.main');
  assert.match(editorSrc, /export\s*\{\s*monaco\s*,\s*defineThemes\s*\}/, 'src/js/editor.js must keep export { monaco, defineThemes }');
  assert.match(themesSrc, /from\s+['"]\.\/monaco\.js['"]/, 'src/js/editor-themes.js must import ./monaco.js');
  assert.doesNotMatch(themesSrc, /editor\.main/, 'src/js/editor-themes.js must not reference editor.main');

  // 4. Built Monaco bundle assertions
  const assetsDir = path.join(bundleDir, 'assets');
  const assetFiles = fs.readdirSync(assetsDir);
  const monacoChunks = assetFiles.filter((f) => /^monaco-.*\.js$/.test(f));
  assert.equal(monacoChunks.length, 1, `Expected 1 monaco-*.js chunk, found: ${monacoChunks.join(', ')}`);

  const monacoChunkPath = path.join(assetsDir, monacoChunks[0]);
  const monacoBytes = fs.statSync(monacoChunkPath).size;
  assert.ok(monacoBytes > 500 * 1024, `Monaco chunk suspiciously small: ${monacoBytes} bytes`);
  assert.ok(
    monacoBytes < 4.5 * 1024 * 1024,
    `Monaco chunk too large (${monacoBytes} bytes >= 4.5 MiB); full editor.main may have regressed`
  );

  const monacoCode = fs.readFileSync(monacoChunkPath, 'utf8');
  const positiveMarkers = [
    'editor.action.triggerSuggest',
    'hideSuggestWidget',
    'selectLastSuggestion',
    'editor.action.commentLine',
    'editor.action.copyLinesDownAction',
    'editor.action.gotoLine',
    'editor.action.selectAll',
    'createDiffEditor',
    'editor.fold',
    'editor.action.marker.next'
  ];
  for (const marker of positiveMarkers) {
    assert.ok(monacoCode.includes(marker), `Built Monaco chunk missing required contribution marker: ${marker}`);
  }

  // Negative markers: verified present in monaco-editor/esm/ (editor.main/languages) and must be absent from built JS
  const allJs = assetFiles
    .filter((f) => f.endsWith('.js'))
    .map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8'))
    .join('\n');
  const negativeMarkers = [
    'monaco-lsp-client',
    'typescriptDefaults',
    'javascriptDefaults',
    'getTypeScriptWorker',
    'freemarker2',
    'qsharp',
    'cypher',
    'abap',
    'solidity'
  ];
  for (const marker of negativeMarkers) {
    assert.ok(!allJs.includes(marker), `Built JS bundle must NOT contain stripped Monaco module marker: ${marker}`);
  }

  return { monacoChunk: monacoChunks[0], monacoBytes };
}

async function testF15KatexPluginAndAssets(bundleDir) {
  // 1. Source PDF.js WASM checks
  const srcWasmDir = path.join(ROOT, 'src', 'public', 'pdfjs', 'wasm');
  assert.equal(
    fs.existsSync(path.join(srcWasmDir, 'openjpeg_nowasm_fallback.js')),
    false,
    'openjpeg_nowasm_fallback.js must be deleted from src/public/pdfjs/wasm/'
  );
  assert.equal(fs.existsSync(path.join(srcWasmDir, 'openjpeg.wasm')), true, 'openjpeg.wasm must remain');
  assert.ok(
    fs.statSync(path.join(srcWasmDir, 'openjpeg.wasm')).size > 100 * 1024,
    'openjpeg.wasm must be intact (>100 KiB)'
  );
  for (const kept of [
    'jbig2.wasm',
    'qcms_bg.wasm',
    'LICENSE_JBIG2',
    'LICENSE_OPENJPEG',
    'LICENSE_PDFJS_JBIG2',
    'LICENSE_PDFJS_OPENJPEG',
    'LICENSE_PDFJS_QCMS',
    'LICENSE_QCMS'
  ]) {
    assert.equal(fs.existsSync(path.join(srcWasmDir, kept)), true, `Required PDF.js WASM/license file missing: ${kept}`);
  }

  // 2. Direct katexWoff2OnlyPlugin unit tests from vite.config.js
  const viteMod = await import(pathToFileURL(path.join(ROOT, 'vite.config.js')).href);
  const plugins = (viteMod.default?.plugins || []).flat();
  const plugin = plugins.find((p) => p && p.name === 'katex-woff2-only');
  assert.ok(plugin, 'vite.config.js must register katex-woff2-only plugin');
  assert.equal(plugin.enforce, 'pre', 'katex-woff2-only plugin must have enforce: "pre"');
  assert.equal(typeof plugin.transform, 'function', 'katex-woff2-only plugin must expose transform()');

  for (const relCss of ['node_modules/katex/dist/katex.min.css', 'node_modules/katex/dist/katex.css']) {
    const absCss = path.join(ROOT, relCss);
    const rawCss = fs.readFileSync(absCss, 'utf8');
    const posixId = `/repo/${relCss}`;
    const winId = `C:\\repo\\${relCss.replace(/\//g, '\\')}`;
    const queryId = `${posixId}?used`;

    for (const id of [posixId, winId, queryId]) {
      const res = plugin.transform(rawCss, id);
      assert.ok(res && typeof res.code === 'string', `Plugin must transform ${id}`);
      const out = res.code;
      const woff2Matches = out.match(/\.woff2\b/gi) || [];
      assert.equal(woff2Matches.length, 20, `Expected 20 .woff2 refs in transformed ${id}, got ${woff2Matches.length}`);
      assert.doesNotMatch(out, /\.woff(?!2)\b/i, `Transformed ${id} must not reference .woff`);
      assert.doesNotMatch(out, /\.ttf\b/i, `Transformed ${id} must not reference .ttf`);
      assert.doesNotMatch(out, /format\(\s*['"]?woff['"]?\s*\)/i, `Transformed ${id} must not contain format(woff)`);
      assert.doesNotMatch(out, /format\(\s*['"]?truetype['"]?\s*\)/i, `Transformed ${id} must not contain format(truetype)`);
      assert.doesNotMatch(out, /,\s*;/, `Transformed ${id} must not leave dangling comma before semicolon`);
    }
  }

  // Synthetic edge-case CSS (single quotes, double quotes, unquoted, multiline)
  const syntheticCss = [
    `@font-face {`,
    `  font-family: KaTeX_Test;`,
    `  src: url('fonts/KaTeX_Test.woff2') format('woff2'),`,
    `       url("fonts/KaTeX_Test.woff") format("woff"),`,
    `       url(fonts/KaTeX_Test.ttf) format(truetype);`,
    `}`
  ].join('\n');
  const synthOut = plugin.transform(syntheticCss, '/repo/node_modules/katex/dist/katex.css');
  assert.ok(synthOut && typeof synthOut.code === 'string');
  assert.match(synthOut.code, /KaTeX_Test\.woff2/);
  assert.doesNotMatch(synthOut.code, /\.woff(?!2)\b/i);
  assert.doesNotMatch(synthOut.code, /\.ttf\b/i);
  assert.doesNotMatch(synthOut.code, /,\s*;/);

  // Non-KaTeX CSS isolation (must return null so Saira.ttf & codicon.ttf are untouched)
  const endfieldCss = fs.readFileSync(path.join(ROOT, 'src', 'styles', 'endfield.css'), 'utf8');
  assert.equal(
    plugin.transform(endfieldCss, path.join(ROOT, 'src', 'styles', 'endfield.css')),
    null,
    'Plugin must ignore src/styles/endfield.css (Saira.ttf)'
  );
  assert.equal(
    plugin.transform(
      `@font-face{src:url('./codicon.ttf') format('truetype')}`,
      '/repo/node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css'
    ),
    null,
    'Plugin must ignore Monaco codicon.css (codicon.ttf)'
  );
  assert.equal(
    plugin.transform(`@font-face{src:url('foo.woff') format('woff')}`, '/repo/src/styles/theme.css'),
    null,
    'Plugin must ignore unrelated CSS files'
  );

  // 3. Built output asset & CSS verification
  const distWasmDir = path.join(bundleDir, 'pdfjs', 'wasm');
  assert.equal(
    fs.existsSync(path.join(distWasmDir, 'openjpeg_nowasm_fallback.js')),
    false,
    'Built output must NOT contain pdfjs/wasm/openjpeg_nowasm_fallback.js'
  );
  assert.equal(fs.existsSync(path.join(distWasmDir, 'openjpeg.wasm')), true, 'Built output must contain openjpeg.wasm');
  assert.equal(fs.existsSync(path.join(distWasmDir, 'jbig2.wasm')), true, 'Built output must contain jbig2.wasm');
  assert.equal(fs.existsSync(path.join(distWasmDir, 'qcms_bg.wasm')), true, 'Built output must contain qcms_bg.wasm');

  // Preserved non-KaTeX fonts
  const distSaira = path.join(bundleDir, 'fonts', 'Saira.ttf');
  assert.equal(fs.existsSync(distSaira), true, 'Built output must preserve fonts/Saira.ttf');
  assert.ok(fs.statSync(distSaira).size > 100 * 1024, 'Built fonts/Saira.ttf must be intact (>100 KiB)');

  const assetsDir = path.join(bundleDir, 'assets');
  const assetFiles = fs.readdirSync(assetsDir);
  const codiconFiles = assetFiles.filter((f) => /^codicon.*\.ttf$/i.test(f));
  assert.ok(codiconFiles.length >= 1, 'Built output must preserve codicon*.ttf');
  assert.ok(
    fs.statSync(path.join(assetsDir, codiconFiles[0])).size > 50 * 1024,
    'Built codicon*.ttf must be intact (>50 KiB)'
  );

  // KaTeX fonts in built assets: 0 .woff, 0 .ttf; 20 total woff2 (19 emitted + 1 inlined <4KB by Vite)
  const katexWoff2Files = assetFiles.filter((f) => /^KaTeX_.*\.woff2$/.test(f));
  const katexWoffFiles = assetFiles.filter((f) => /^KaTeX_.*\.woff$/.test(f));
  const katexTtfFiles = assetFiles.filter((f) => /^KaTeX_.*\.ttf$/.test(f));
  assert.equal(katexWoffFiles.length, 0, `Expected 0 KaTeX_*.woff files, found: ${katexWoffFiles.join(', ')}`);
  assert.equal(katexTtfFiles.length, 0, `Expected 0 KaTeX_*.ttf files, found: ${katexTtfFiles.join(', ')}`);

  // Emitted CSS checks
  const cssFiles = assetFiles.filter((f) => f.endsWith('.css'));
  assert.ok(cssFiles.length >= 1, 'Expected at least 1 emitted CSS bundle');
  const allCss = cssFiles.map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8')).join('\n');

  const inlinedWoff2Count = (allCss.match(/data:font\/woff2;base64,/g) || []).length;
  assert.equal(
    katexWoff2Files.length + inlinedWoff2Count,
    20,
    `Expected 20 total KaTeX woff2 fonts (emitted=${katexWoff2Files.length} + inlined=${inlinedWoff2Count})`
  );
  const katexFontFaces = allCss.match(/@font-face\{[^}]*font-family:KaTeX_[^}]*\}/g) || [];
  assert.equal(katexFontFaces.length, 20, `Expected 20 KaTeX @font-face rules in CSS, found ${katexFontFaces.length}`);
  for (const face of katexFontFaces) {
    assert.match(face, /format\(["']?woff2["']?\)/i, `KaTeX @font-face missing woff2 format: ${face}`);
    assert.doesNotMatch(face, /format\(["']?(?:woff|truetype)["']?\)/i, `KaTeX @font-face must not contain woff/truetype: ${face}`);
  }
  assert.doesNotMatch(allCss, /KaTeX_[^)'"]*\.(?:woff(?!2)|ttf)\b/i, 'Emitted CSS must not reference KaTeX .woff or .ttf');
  assert.match(allCss, /Saira\.ttf/i, 'Emitted CSS must preserve Saira.ttf reference');
  assert.match(allCss, /codicon[^)'"]*\.ttf/i, 'Emitted CSS must preserve codicon*.ttf reference');

  return { katexEmittedWoff2: katexWoff2Files.length, katexInlinedWoff2: inlinedWoff2Count, codiconFile: codiconFiles[0] };
}

(async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  await testF11BuildFiles(pkg);
  await testF12ElectronLanguages(pkg);
  await testF13CompressionAndSchema(pkg);
  await testPackagingHooks(pkg);

  const bundle = resolveBundleDir();
  try {
    const monacoStats = await testF14MonacoSourceAndBundle(bundle.dir);
    const fontStats = await testF15KatexPluginAndAssets(bundle.dir);
    console.log(
      `PASS packaging optimization: F1.1-F1.5 verified (${monacoStats.monacoChunk} = ${(monacoStats.monacoBytes / 1024 / 1024).toFixed(2)} MiB, KaTeX woff2 = ${fontStats.katexEmittedWoff2} emitted + ${fontStats.katexInlinedWoff2} inlined, codicon = ${fontStats.codiconFile}, tempBuild=${bundle.isTemp})`
    );
  } finally {
    bundle.cleanup();
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
