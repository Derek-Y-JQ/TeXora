'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const encoding = require('../electron/lib/encoding');
const { ProjectService, projectRootKey } = require('../electron/lib/fsops');
const { searchProject, replaceProject } = require('../electron/lib/search');
const { History } = require('../electron/lib/history');
const { Store, DEFAULT_SETTINGS } = require('../electron/lib/store');
const runMod = require('../electron/lib/run');
const codeTools = require('../electron/lib/code-tools');
const texenvMod = require('../electron/lib/texenv');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockStore(initial = {}) {
  const data = { ...initial };
  return {
    get(key, fallback) {
      return Object.hasOwn(data, key) ? data[key] : fallback;
    },
    set(key, val) {
      data[key] = val;
    },
    _data: data
  };
}

async function testFsops() {
  const root = makeTempDir('texora-fsops-');
  try {
    // 1. projectRootKey: 40-char SHA-1 hex, distinct for projects sharing >12-char prefix
    const keyA = projectRootKey(path.join(root, 'shared_prefix_project_alpha'));
    const keyB = projectRootKey(path.join(root, 'shared_prefix_project_beta'));
    assert.match(keyA, /^[0-9a-f]{40}$/);
    assert.match(keyB, /^[0-9a-f]{40}$/);
    assert.notEqual(keyA, keyB);

    // 2. assets() split: .tex/.ltx ONLY in tex; .sty/.cls ONLY in styles
    fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}Hi\\end{document}\n');
    fs.writeFileSync(path.join(root, 'extra.ltx'), '% ltx');
    fs.writeFileSync(path.join(root, 'custom.sty'), '\\ProvidesPackage{custom}');
    fs.writeFileSync(path.join(root, 'thesis.cls'), '\\ProvidesClass{thesis}');
    fs.writeFileSync(path.join(root, 'refs.bib'), '@article{a, title={T}}');
    fs.writeFileSync(path.join(root, 'figures', 'pic.png'), Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00, 0x01]));

    const store = makeMockStore({ 'general.language': 'zh-CN' });
    const svc = new ProjectService(store, root);
    await svc.open(root);
    try {
      const assets = await svc.assets();
      assert.deepEqual(assets.tex.slice().sort(), ['extra.ltx', 'main.tex']);
      assert.deepEqual(assets.styles.slice().sort(), ['custom.sty', 'thesis.cls']);
      assert.deepEqual(assets.bib, ['refs.bib']);
      assert.deepEqual(assets.images, ['figures/pic.png']);
      assert.equal(assets.all.includes('custom.sty'), true);
      assert.equal(assets.all.includes('thesis.cls'), true);

      // 3. read() & write() encoding preservation (GBK, UTF-16LE with BOM on unknown ext, explicit conversion)
      const gbkFile = path.join(root, 'gbk_doc.tex');
      const gbkOrig = '% !TeX program = xelatex\n\\documentclass{ctexart}\n\\begin{document}\n中文GBK保存测试\n\\end{document}\n';
      await encoding.writeTextFile(gbkFile, gbkOrig, { encoding: 'gbk' });
      const rdGbk = await svc.read(gbkFile);
      assert.equal(rdGbk.encoding, 'gb18030');
      assert.equal(rdGbk.bom, false);
      assert.equal(rdGbk.eol, 'LF');
      assert.equal(rdGbk.magic.program, 'xelatex');
      assert.equal(rdGbk.text, gbkOrig);

      const gbkUpdated = gbkOrig.replace('保存测试', '无损写回');
      const wrGbk = await svc.write(gbkFile, gbkUpdated);
      assert.equal(wrGbk.encoding, 'gb18030');
      // Verify bytes on disk are genuine GB18030 (NOT UTF-8)
      const rawDisk = fs.readFileSync(gbkFile);
      assert.equal(encoding.detectAndDecode(rawDisk, { defaultLocale: 'zh-CN' }).encoding, 'gb18030');
      assert.equal(encoding.detectAndDecode(rawDisk, { defaultLocale: 'zh-CN' }).text, gbkUpdated);

      // UTF-16LE with BOM on unknown extension .xyz must NOT be treated as binary
      const u16File = path.join(root, 'notes.xyz');
      await encoding.writeTextFile(u16File, 'UTF-16 中文笔记', { encoding: 'utf-16le', bom: true });
      const rdU16 = await svc.read(u16File);
      assert.equal(rdU16.binary, undefined);
      assert.equal(rdU16.encoding, 'utf-16le');
      assert.equal(rdU16.bom, true);
      assert.equal(rdU16.text, 'UTF-16 中文笔记');
      await svc.write(u16File, 'UTF-16 已修改');
      const rawU16 = fs.readFileSync(u16File);
      assert.deepEqual(rawU16.subarray(0, 2), Buffer.from([0xFF, 0xFE]));
      assert.equal(encoding.detectAndDecode(rawU16).text, 'UTF-16 已修改');

      // Explicit encoding conversion & BOM non-leak across conversions
      const convRes = await svc.write(gbkFile, gbkUpdated, { encoding: 'utf-8', bom: false });
      assert.equal(convRes.encoding, 'utf-8');
      assert.equal(encoding.detectAndDecode(fs.readFileSync(gbkFile)).encoding, 'utf-8');

      // utf-16le (BOM=true) -> utf-8 (no opts.bom) must NOT leak BOM
      const u16ToUtf8 = path.join(root, 'u16_to_utf8.tex');
      await encoding.writeTextFile(u16ToUtf8, 'UTF-16 转换测试\n', { encoding: 'utf-16le', bom: true });
      await svc.read(u16ToUtf8);
      await svc.write(u16ToUtf8, 'UTF-8 无 BOM\n', { encoding: 'utf-8' });
      const rawNoBom = fs.readFileSync(u16ToUtf8);
      assert.equal(encoding.detectAndDecode(rawNoBom).encoding, 'utf-8');
      assert.equal(encoding.detectAndDecode(rawNoBom).bom, false);

      // utf-16le (BOM=true) -> gb18030 -> utf-8 must NOT leak phantom BOM
      const encKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
      const chainBom = path.join(root, 'chain_bom.tex');
      await encoding.writeTextFile(chainBom, '链式转换测试\n', { encoding: 'utf-16le', bom: true });
      await svc.read(chainBom);
      await svc.write(chainBom, '转为 GB18030 测试\n', { encoding: 'gb18030' });
      assert.equal(svc.fileEncodings.get(encKey(chainBom)).bom, false);
      await svc.write(chainBom, '再转为 UTF-8 测试\n', { encoding: 'utf-8' });
      const rawChain = fs.readFileSync(chainBom);
      assert.equal(encoding.detectAndDecode(rawChain).bom, false);
      assert.notDeepEqual(rawChain.subarray(0, 3), Buffer.from([0xEF, 0xBB, 0xBF]));

      // utf-8 (BOM=true) -> gb18030 -> utf-8 must NOT resurrect stale BOM
      const u8BomChain = path.join(root, 'u8_bom_chain.tex');
      await encoding.writeTextFile(u8BomChain, 'UTF8 BOM 链式\n', { encoding: 'utf-8', bom: true });
      await svc.read(u8BomChain);
      await svc.write(u8BomChain, 'GB18030 中间态\n', { encoding: 'gb18030' });
      await svc.write(u8BomChain, 'UTF8 最终态\n', { encoding: 'utf-8' });
      assert.equal(encoding.detectAndDecode(fs.readFileSync(u8BomChain)).bom, false);

      // Brand-new UTF-16LE / UTF-16BE files (never previously read) default to BOM=true so CJK-only content round-trips cleanly
      for (const u16Enc of ['utf-16le', 'utf-16be']) {
        const brandNewU16 = path.join(root, `brand_new_${u16Enc}.tex`);
        await svc.write(brandNewU16, '中文测试\n', { encoding: u16Enc });
        const rawBrandNew = fs.readFileSync(brandNewU16);
        const expectedBom = u16Enc === 'utf-16le' ? Buffer.from([0xFF, 0xFE]) : Buffer.from([0xFE, 0xFF]);
        assert.deepEqual(rawBrandNew.subarray(0, 2), expectedBom, `brand-new ${u16Enc} must write BOM`);
        const reread = await svc.read(brandNewU16);
        assert.equal(reread.encoding, u16Enc);
        assert.equal(reread.bom, true);
        assert.equal(reread.text, '中文测试\n');
      }
      // Explicit bom:false on brand-new UTF-16LE is still honored, and re-saving a read BOM-less UTF-16LE preserves bom:false
      const explicitNoBomU16 = path.join(root, 'explicit_nobom_u16.tex');
      await svc.write(explicitNoBomU16, '\\documentclass{article}\nHello\n', { encoding: 'utf-16le', bom: false });
      assert.notDeepEqual(fs.readFileSync(explicitNoBomU16).subarray(0, 2), Buffer.from([0xFF, 0xFE]));
      const rdNoBomU16 = await svc.read(explicitNoBomU16);
      assert.equal(rdNoBomU16.encoding, 'utf-16le');
      assert.equal(rdNoBomU16.bom, false);
      await svc.write(explicitNoBomU16, '\\documentclass{article}\nHello updated\n');
      assert.notDeepEqual(fs.readFileSync(explicitNoBomU16).subarray(0, 2), Buffer.from([0xFF, 0xFE]));

      // CRLF -> LF write must update cached eol accurately
      const eolFile = path.join(root, 'eol_track.tex');
      fs.writeFileSync(eolFile, 'line1\r\nline2\r\n', 'utf8');
      const rdEol = await svc.read(eolFile);
      assert.equal(rdEol.eol, 'CRLF');
      await svc.write(eolFile, 'line1\nline2\n');
      assert.equal(svc.fileEncodings.get(encKey(eolFile)).eol, 'LF');

      // rename / moveInto / remove maintain fileEncodings cleanly
      const gbk2 = path.join(root, 'gbk_move.tex');
      await encoding.writeTextFile(gbk2, '中文移动测试内容', { encoding: 'gbk' });
      await svc.read(gbk2);
      const renamed = await svc.rename(gbk2, 'gbk_renamed.tex');
      await svc.write(renamed, '中文重命名后写回');
      assert.equal(encoding.detectAndDecode(fs.readFileSync(renamed), { defaultLocale: 'zh-CN' }).encoding, 'gb18030');
      const subDir = await svc.createDir(root, 'moved');
      const moved = await svc.moveInto(renamed, subDir);
      await svc.write(moved, '中文移动目录后写回');
      assert.equal(encoding.detectAndDecode(fs.readFileSync(moved), { defaultLocale: 'zh-CN' }).encoding, 'gb18030');
      await svc.remove(moved);
      assert.equal(svc.fileEncodings.has(encKey(moved)), false);
    } finally {
      svc.close();
    }

    // 4. detectRootFile edge cases
    // 4a. Commented \documentclass, escaped \% vs \\%, >4KB header, subfiles rejection
    const projA = makeTempDir('texora-root-a-');
    try {
      const storeA = makeMockStore({ 'general.language': 'zh-CN' });
      const svcA = new ProjectService(storeA, projA);
      fs.writeFileSync(path.join(projA, 'sub.tex'), '\\documentclass[realroot.tex]{subfiles}\n\\begin{document}Sub\\end{document}\n');
      fs.writeFileSync(path.join(projA, 'commented.tex'), '% \\documentclass{article}\nfoo \\\\% \\documentclass{book}\n');
      const bigLicense = '% ' + 'L'.repeat(10000) + '\n';
      fs.writeFileSync(path.join(projA, 'realroot.tex'), bigLicense + '100\\% \\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n');
      const detected = await svcA.detectRootFile(projA);
      assert.equal(detected, path.join(projA, 'realroot.tex'));

      // Persisted SHA-1 override wins
      const overrideFile = path.join(projA, 'commented.tex');
      storeA.set('project.rootFiles', { [projectRootKey(projA)]: overrideFile });
      assert.equal(await svcA.detectRootFile(projA), overrideFile);
      assert.equal(await svcA.detectRootFile(projA, { ignorePersisted: true }), path.join(projA, 'realroot.tex'));
    } finally {
      fs.rmSync(projA, { recursive: true, force: true });
    }

    // 4b. Shallowest-first sort prevents >120 deep files in aaa/ from crowding out top-level custom.tex
    const projB = makeTempDir('texora-root-b-');
    try {
      const deepDir = path.join(projB, 'aaa', 'deep');
      fs.mkdirSync(deepDir, { recursive: true });
      for (let i = 0; i < 130; i++) {
        fs.writeFileSync(path.join(deepDir, `frag_${String(i).padStart(3, '0')}.tex`), `Fragment ${i}\n`);
      }
      const topDoc = path.join(projB, 'zzz_dissertation.tex');
      fs.writeFileSync(topDoc, '\\documentclass{book}\n\\begin{document}\nHi\n\\end{document}\n');
      const svcB = new ProjectService(makeMockStore(), projB);
      assert.equal(await svcB.detectRootFile(projB), topDoc);
    } finally {
      fs.rmSync(projB, { recursive: true, force: true });
    }

    // 4c. % !TeX root votes pick explicitly referenced root + works on GBK files
    const projC = makeTempDir('texora-root-c-');
    try {
      fs.mkdirSync(path.join(projC, 'chapters'), { recursive: true });
      const alpha = path.join(projC, 'alpha.tex');
      const beta = path.join(projC, 'beta.tex');
      await encoding.writeTextFile(alpha, '\\documentclass{ctexart}\n\\begin{document}\n甲文档\n\\end{document}\n', { encoding: 'gbk' });
      await encoding.writeTextFile(beta, '\\documentclass{ctexart}\n\\begin{document}\n乙文档主入口\n\\end{document}\n', { encoding: 'gbk' });
      await encoding.writeTextFile(path.join(projC, 'chapters', 'c1.tex'), '% !TeX root = ../beta.tex\n第一章内容\n', { encoding: 'gbk' });
      await encoding.writeTextFile(path.join(projC, 'chapters', 'c2.tex'), '% !TeX root = ../beta.tex\n第二章内容\n', { encoding: 'gbk' });
      const svcC = new ProjectService(makeMockStore({ 'general.language': 'zh-CN' }), projC);
      assert.equal(await svcC.detectRootFile(projC), beta);
      // Relative root path must also honor % !TeX root votes identically
      const relProjC = path.relative(process.cwd(), projC);
      assert.equal(await svcC.detectRootFile(relProjC), beta);
    } finally {
      fs.rmSync(projC, { recursive: true, force: true });
    }

    // 4d. Security: detectRootFile rejects escaping symlinks (preferred, walked, persisted) & symlinks to non-TeX files
    const outsideDir = makeTempDir('texora-outside-sym-');
    const projD = makeTempDir('texora-root-d-sym-');
    try {
      const outsideSecretTex = path.join(outsideDir, 'secret.tex');
      fs.writeFileSync(outsideSecretTex, '\\documentclass{article}\n\\begin{document}Secret\\end{document}\n');
      fs.writeFileSync(path.join(projD, 'secret.key'), '\\documentclass{article}\nSECRET\n');
      const realDoc = path.join(projD, 'real.tex');
      fs.writeFileSync(realDoc, '\\documentclass{article}\n\\begin{document}Real\\end{document}\n');
      const mainEscape = path.join(projD, 'main.tex');
      const evilEscape = path.join(projD, 'evil.tex');
      const nonTexLink = path.join(projD, 'nontex.tex');
      fs.symlinkSync(outsideSecretTex, mainEscape);
      fs.symlinkSync(outsideSecretTex, evilEscape);
      fs.symlinkSync(path.join(projD, 'secret.key'), nonTexLink);

      const storeD = makeMockStore({
        'general.language': 'zh-CN',
        'project.rootFiles': { [projectRootKey(projD)]: mainEscape }
      });
      const svcD = new ProjectService(storeD, projD);
      assert.equal(await svcD.detectRootFile(projD), realDoc);

      // Even if no real.tex exists, escaping symlinks must never be returned
      fs.unlinkSync(realDoc);
      assert.equal(await svcD.detectRootFile(projD), '');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
      fs.rmSync(projD, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testSearchAndHistory() {
  const root = makeTempDir('texora-search-hist-');
  const histBase = makeTempDir('texora-hist-store-');
  try {
    const gbkFile = path.join(root, 'chap.tex');
    const u16File = path.join(root, 'u16.tex');
    await encoding.writeTextFile(gbkFile, '\\section{旧标题}\n这是GBK中文内容。\n', { encoding: 'gbk' });
    await encoding.writeTextFile(u16File, '\\section{旧标题}\nUTF16 内容。\n', { encoding: 'utf-16le', bom: true });

    // searchProject finds Chinese text in both GBK and UTF-16LE files
    const found = await searchProject(root, { query: '旧标题', defaultLocale: 'zh-CN' });
    assert.equal(found.ok, true);
    assert.equal(found.matches.length, 2);

    // replaceProject updates both while preserving GBK and UTF-16LE+BOM on disk
    const rep = await replaceProject(root, { query: '旧标题', replacement: '新标题', defaultLocale: 'zh-CN' });
    assert.equal(rep.ok, true);
    assert.equal(rep.files, 2);
    assert.equal(rep.replacements, 2);

    const gbkAfter = encoding.detectAndDecode(fs.readFileSync(gbkFile), { defaultLocale: 'zh-CN' });
    assert.equal(gbkAfter.encoding, 'gb18030');
    assert.equal(gbkAfter.text.includes('新标题'), true);

    const u16After = encoding.detectAndDecode(fs.readFileSync(u16File));
    assert.equal(u16After.encoding, 'utf-16le');
    assert.equal(u16After.bom, true);
    assert.equal(u16After.text.includes('新标题'), true);

    // History restore on GBK file preserves GBK encoding & records uncorrupted before-restore snapshot
    const hist = new History(root, histBase);
    hist.setRoot(root, 14);
    const snapId = hist.snapshot(gbkFile, '\\section{历史版本}\n原始内容。\n', 'save');
    assert.ok(snapId);
    const restored = await hist.restore(snapId);
    assert.equal(restored.ok, true);
    assert.equal(restored.encoding, 'gb18030');
    const diskAfterRestore = encoding.detectAndDecode(fs.readFileSync(gbkFile), { defaultLocale: 'zh-CN' });
    assert.equal(diskAfterRestore.encoding, 'gb18030');
    assert.equal(diskAfterRestore.text, '\\section{历史版本}\n原始内容。\n');
    const beforeSnap = hist.list(gbkFile).find((it) => it.reason === 'before-restore');
    assert.ok(beforeSnap);
    assert.equal(hist.read(beforeSnap.id).content.includes('新标题'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(histBase, { recursive: true, force: true });
  }
}

async function testStore() {
  // 1. DEFAULT_SETTINGS schema
  assert.equal(DEFAULT_SETTINGS.build.bibliography, 'auto');
  assert.equal(DEFAULT_SETTINGS.build.shellEscape, 'ask');
  assert.deepEqual(DEFAULT_SETTINGS.build.shellEscapeProjects, {});
  assert.equal(DEFAULT_SETTINGS.build.outputMode, 'auto');
  assert.equal(DEFAULT_SETTINGS.build.maxRuns, 5);
  assert.equal(DEFAULT_SETTINGS.build.compileTarget, 'auto');
  assert.equal(DEFAULT_SETTINGS.build.miktexAutoInstall, 'always');
  assert.equal(DEFAULT_SETTINGS.tex.texinputs, '');
  assert.equal(DEFAULT_SETTINGS.tex.bibinputs, '');
  assert.equal(DEFAULT_SETTINGS.tex.bstinputs, '');
  assert.equal(DEFAULT_SETTINGS.tex.extraPath, '');
  assert.deepEqual(DEFAULT_SETTINGS.project, { rootFiles: {} });

  // 2. Fresh store does NOT write settings.json on load
  const dirFresh = makeTempDir('texora-store-fresh-');
  try {
    const s = new Store(dirFresh);
    assert.equal(s.get('build.bibliography'), 'auto');
    assert.equal(s.get('migrations.bibAuto235'), true);
    assert.equal(fs.existsSync(s.file), false);
  } finally {
    fs.rmSync(dirFresh, { recursive: true, force: true });
  }

  // 3. Legacy bibliography: 'biber' migrates once to 'auto', then preserves explicit user re-selection & reset()
  const dirLegacy = makeTempDir('texora-store-legacy-');
  try {
    fs.writeFileSync(path.join(dirLegacy, 'settings.json'), JSON.stringify({
      build: { bibliography: 'biber' }
    }));
    const s1 = new Store(dirLegacy);
    assert.equal(s1.get('build.bibliography'), 'auto');
    assert.equal(s1.get('migrations.bibAuto235'), true);

    s1.set('build.bibliography', 'biber');
    const s2 = new Store(dirLegacy);
    assert.equal(s2.get('build.bibliography'), 'biber');

    // Full reset preserves migrations so subsequent explicit 'biber' is NOT clobbered on reload
    s2.reset();
    assert.equal(s2.get('build.bibliography'), 'auto');
    assert.equal(s2.get('migrations.bibAuto235'), true);
    s2.set('build.bibliography', 'biber');
    const s3 = new Store(dirLegacy);
    assert.equal(s3.get('build.bibliography'), 'biber');
  } finally {
    fs.rmSync(dirLegacy, { recursive: true, force: true });
  }

  // 4. Legacy explicit 'bibtex' is NOT overwritten by migration
  const dirBibtex = makeTempDir('texora-store-bibtex-');
  try {
    fs.writeFileSync(path.join(dirBibtex, 'settings.json'), JSON.stringify({
      build: { bibliography: 'bibtex' }
    }));
    const s = new Store(dirBibtex);
    assert.equal(s.get('build.bibliography'), 'bibtex');
    assert.equal(s.get('migrations.bibAuto235'), true);
  } finally {
    fs.rmSync(dirBibtex, { recursive: true, force: true });
  }
}

async function testRun() {
  assert.equal(typeof runMod.tmpFile, 'function');
  assert.equal(typeof runMod.openOutFile, 'function');
  assert.equal(typeof runMod.commandFor, 'function');

  // 1. Transient lock errors (EBUSY, EPERM, EACCES) retry and succeed
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    let calls = 0;
    const opened = await runMod.openOutFile('/tmp/fake-locked.log', {
      delays: [1, 1, 1],
      sleep: async () => {},
      openSync: (file) => {
        calls++;
        if (calls <= 2) {
          const err = new Error('locked');
          err.code = code;
          throw err;
        }
        return 42;
      }
    });
    assert.equal(calls, 3);
    assert.equal(opened.fd, 42);
    assert.equal(opened.file, '/tmp/fake-locked.log');
    assert.equal(opened.fellBack, false);
  }

  // 2. Persistent EBUSY falls back to a fresh tmpFile('cmd')
  let attempts = 0;
  const fell = await runMod.openOutFile('/tmp/always-locked.log', {
    delays: [1, 1],
    sleep: async () => {},
    openSync: (file) => {
      attempts++;
      if (file === '/tmp/always-locked.log') {
        const err = new Error('busy');
        err.code = 'EBUSY';
        throw err;
      }
      return 99;
    }
  });
  assert.equal(attempts, 4); // 1 initial + 2 retries + 1 fallback
  assert.equal(fell.fd, 99);
  assert.equal(fell.fellBack, true);
  assert.notEqual(fell.file, '/tmp/always-locked.log');
  assert.equal(path.basename(fell.file).startsWith('cmd-'), true);

  // 3. Non-lock error (ENOENT) fails fast after 1 attempt
  let enoentCalls = 0;
  await assert.rejects(
    () => runMod.openOutFile('/nonexistent/dir/file.log', {
      delays: [1, 1],
      sleep: async () => {},
      openSync: () => {
        enoentCalls++;
        const err = new Error('no dir');
        err.code = 'ENOENT';
        throw err;
      }
    }),
    { code: 'ENOENT' }
  );
  assert.equal(enoentCalls, 1);

  // 4. End-to-end run() with persistently locked preferred outFile tails fallback file cleanly
  const lockedPath = path.join(os.tmpdir(), `texora-locked-${process.pid}.log`);
  const res = await runMod.run(process.execPath, ['-e', 'console.log("hello-fallback-ok")'], {
    outFile: lockedPath,
    _openRetryDelays: [1, 1],
    _sleep: async () => {},
    _openSync: (file, flags) => {
      if (file === lockedPath) {
        const err = new Error('busy');
        err.code = 'EBUSY';
        throw err;
      }
      return fs.openSync(file, flags);
    }
  });
  try {
    assert.equal(res.code, 0);
    assert.equal(res.timedOut, false);
    assert.notEqual(res.file, lockedPath);
    assert.equal(res.output.includes('hello-fallback-ok'), true);
  } finally {
    if (res.file && res.file !== lockedPath) fs.rmSync(res.file, { force: true });
  }

  // 5. Throwing onChunk during async spawn error must resolve cleanly without crashing or leaking timers
  const errRes = await runMod.run('/nonexistent/binary/texora-throws-chunk-test', [], {
    timeout: 5000,
    onChunk: () => { throw new Error('chunk callback blew up'); }
  });
  try {
    assert.equal(errRes.code, -1);
    assert.equal(errRes.output.includes('[spawn error]'), true);
  } finally {
    if (errRes.file) fs.rmSync(errRes.file, { force: true });
  }
}

async function testCodeTools() {
  const { shellEscapeEnabled, trustShellEscape, detectSpecialPackages, projectKey } = codeTools;

  // 1. shellEscapeEnabled & trustShellEscape
  const store = makeMockStore({
    'build.shellEscape': 'ask',
    'build.shellEscapeProjects': {},
    'code.mintedProjects': {}
  });
  const proj1 = '/tmp/texora-proj-one';
  const proj2 = '/tmp/texora-proj-two';

  assert.equal(shellEscapeEnabled(store, proj1), false);
  assert.equal(trustShellEscape(store, proj1), true);
  assert.equal(shellEscapeEnabled(store, proj1), true);
  assert.equal(shellEscapeEnabled(store, proj1 + '/'), true);
  assert.equal(shellEscapeEnabled(store, proj2), false);

  // Legacy code.mintedProjects unification
  store.set('code.mintedProjects', { [projectKey(proj2)]: true });
  assert.equal(shellEscapeEnabled(store, proj2), true);

  // Policy 'always'
  store.set('build.shellEscape', 'always');
  assert.equal(shellEscapeEnabled(store, '/tmp/untrusted'), true);
  assert.equal(shellEscapeEnabled(store, ''), true);

  // Policy 'never' overrides both shellEscapeProjects and mintedProjects
  store.set('build.shellEscape', 'never');
  assert.equal(shellEscapeEnabled(store, proj1), false);
  assert.equal(shellEscapeEnabled(store, proj2), false);

  // 2. detectSpecialPackages
  // Comments, inline \verb / \verb*, and verbatim/comment environments (incl. % inside verbatim) ignored
  const commented = [
    '% \\usepackage{minted}',
    'text \\\\% \\usepackage{svg}',
    'Use \\verb|\\usepackage{pythontex}| and \\verb*+\\usepackage{minted}+ inline.',
    '\\begin{comment}\\usepackage{pythontex}\\end{comment}',
    '\\begin{verbatim}\\tikzexternalize\\end{verbatim}',
    '\\begin{verbatim}\\usepackage{svg} % comment inside verbatim\\end{verbatim}'
  ].join('\n');
  assert.deepEqual(detectSpecialPackages(commented), { shellEscape: [], outputDirSensitive: [] });

  // Commented-out \begin{verbatim} must NOT swallow subsequent real \usepackage
  assert.deepEqual(detectSpecialPackages('% \\begin{verbatim}\n\\usepackage{minted}\n'), {
    shellEscape: ['minted'],
    outputDirSensitive: ['minted']
  });

  // Escaped percent is NOT a comment
  assert.deepEqual(detectSpecialPackages('100\\% \\usepackage{minted}'), {
    shellEscape: ['minted'],
    outputDirSensitive: ['minted']
  });

  // Comma-separated, bracket options with nested braces, RequirePackage, tikzexternalize dedup
  const rich = [
    '\\usepackage{amsmath, minted, booktabs}',
    '\\usepackage[cachedir={_minted-out}, outputdir=.latex_cache]{minted}',
    '\\RequirePackage[inkscapelatex=false]{svg}',
    '\\usetikzlibrary{arrows.meta, external, calc}',
    '\\tikzexternalize[prefix=tikz/]',
    '\\usepackage{epstopdf, graphviz, dot2texi, plantuml}',
    '\\usepackage{gnuplottex, pythontex, asymptote, sagetex, auto-pst-pdf}',
    '\\usetikzlibrary{myexternal}'
  ].join('\n');
  const richRes = detectSpecialPackages(rich);
  for (const p of ['minted', 'svg', 'tikzexternalize', 'epstopdf', 'graphviz', 'dot2texi', 'plantuml', 'gnuplottex', 'pythontex', 'asymptote', 'sagetex', 'auto-pst-pdf']) {
    assert.equal(richRes.shellEscape.includes(p), true, `missing ${p} in shellEscape`);
  }
  assert.equal(richRes.shellEscape.filter((x) => x === 'tikzexternalize').length, 1);
  for (const p of ['minted', 'svg', 'tikzexternalize', 'gnuplottex', 'pythontex', 'asymptote', 'sagetex', 'auto-pst-pdf']) {
    assert.equal(richRes.outputDirSensitive.includes(p), true, `missing ${p} in outputDirSensitive`);
  }
  for (const p of ['epstopdf', 'graphviz', 'dot2texi', 'plantuml']) {
    assert.equal(richRes.outputDirSensitive.includes(p), false, `${p} should not be outputDirSensitive`);
  }

  // markdown shellEscape option handling
  assert.deepEqual(detectSpecialPackages('\\usepackage{markdown}'), { shellEscape: [], outputDirSensitive: [] });
  assert.deepEqual(detectSpecialPackages('\\usepackage[shellEscape=false]{markdown}'), { shellEscape: [], outputDirSensitive: [] });
  assert.deepEqual(detectSpecialPackages('\\usepackage[shellEscape]{markdown}'), { shellEscape: ['markdown'], outputDirSensitive: [] });
  assert.deepEqual(detectSpecialPackages('\\usepackage[hashEnumerators, shellEscape=true]{markdown}'), { shellEscape: ['markdown'], outputDirSensitive: [] });

  // Local \input / \include with rootDir (GBK preamble, cycles, path traversal & symlink escape blocked)
  const pkgRoot = makeTempDir('texora-pkg-scan-');
  const outsideFile = path.join(path.dirname(pkgRoot), `outside-${process.pid}.tex`);
  try {
    await encoding.writeTextFile(
      path.join(pkgRoot, 'preamble.tex'),
      '% 中文GBK导言区注释\n\\usepackage{minted}\n\\input{cyc_a}\n',
      { encoding: 'gbk' }
    );
    fs.writeFileSync(path.join(pkgRoot, 'cyc_a.tex'), '\\input{cyc_b}\n\\usepackage{svg}\n');
    fs.writeFileSync(path.join(pkgRoot, 'cyc_b.tex'), '\\input{cyc_a}\n');
    fs.writeFileSync(outsideFile, '\\usepackage{pythontex}\n');
    fs.symlinkSync(outsideFile, path.join(pkgRoot, 'sym_escape.tex'));

    const mainSrc = `\\documentclass{article}\n\\input{preamble}\n\\input{../${path.basename(outsideFile)}}\n\\input{sym_escape}\n`;
    const scanned = detectSpecialPackages(mainSrc, pkgRoot);
    assert.equal(scanned.shellEscape.includes('minted'), true);
    assert.equal(scanned.shellEscape.includes('svg'), true);
    assert.equal(scanned.shellEscape.includes('pythontex'), false, 'must not read outside rootDir via ../ or symlink');
  } finally {
    fs.rmSync(pkgRoot, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
}

async function testTexEnv() {
  const {
    TexEnv,
    ENGINE_BINARIES,
    candidateDirs,
    captureLoginShellEnv,
    splitSearchPaths,
    mergeKpathseaVar,
    parseMpmFindPackage,
    parseTlmgrFileSearch
  } = texenvMod;

  // 1. ENGINE_BINARIES completeness
  for (const key of [
    'latex', 'dvips', 'ps2pdf', 'dvipdfmx', 'platex', 'uplatex',
    'bibtex8', 'upbibtex', 'pbibtex', 'makeindex', 'makeglossaries',
    'makeglossaries-lite', 'xindy', 'perl', 'tectonic'
  ]) {
    assert.ok(ENGINE_BINARIES[key], `ENGINE_BINARIES missing ${key}`);
  }

  // 2. candidateDirs cross-platform (Windows, macOS, Linux)
  const winDirs = candidateDirs({
    platform: 'win32',
    homedir: 'C:\\Users\\Alice',
    env: {
      SystemDrive: 'C:',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\Alice',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      ProgramData: 'C:\\ProgramData'
    },
    fsImpl: {
      existsSync: (p) => p === 'C:\\' || p === 'D:\\',
      readdirSync: (dir) => {
        if (dir === 'D:\\texlive') return ['2021', '2025', '2023', 'readme'];
        if (dir === 'C:\\Program Files\\texlive') return ['2024'];
        return [];
      }
    }
  });
  const i2025 = winDirs.indexOf('D:\\texlive\\2025\\bin\\windows');
  const i2023 = winDirs.indexOf('D:\\texlive\\2023\\bin\\windows');
  const i2021 = winDirs.indexOf('D:\\texlive\\2021\\bin\\win32');
  assert.ok(i2025 >= 0 && i2023 > i2025 && i2021 > i2023, 'Windows TeX Live years must sort descending with windows & win32');
  assert.equal(winDirs.includes('C:\\Program Files\\texlive\\2024\\bin\\windows'), true);
  assert.equal(winDirs.includes('C:\\Program Files\\texlive\\2024\\bin\\win32'), true);
  assert.equal(winDirs.includes('D:\\MiKTeX\\texmfs\\install\\miktex\\bin\\x64'), true);
  assert.equal(winDirs.includes('D:\\CTeX\\MiKTeX\\miktex\\bin'), true);
  assert.equal(winDirs.includes('C:\\Users\\Alice\\AppData\\Roaming\\TinyTeX\\bin\\win32'), true);
  assert.equal(winDirs.includes('C:\\Users\\Alice\\scoop\\shims'), true);
  assert.equal(winDirs.includes('C:\\ProgramData\\chocolatey\\bin'), true);
  assert.equal(winDirs.includes('C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WinGet\\Links'), true);
  assert.equal(winDirs.includes('D:\\Strawberry\\perl\\bin'), true);

  const macDirs = candidateDirs({
    platform: 'darwin',
    homedir: '/Users/alice',
    fsImpl: {
      existsSync: () => true,
      readdirSync: (dir) => (dir === '/usr/local/texlive' ? ['2023', '2025'] : [])
    }
  });
  assert.equal(macDirs[0], '/Library/TeX/texbin');
  assert.ok(macDirs.indexOf('/usr/local/texlive/2025/bin/universal-darwin') < macDirs.indexOf('/usr/local/texlive/2023/bin/universal-darwin'));
  assert.equal(macDirs.includes('/Users/alice/Library/TinyTeX/bin/universal-darwin'), true);
  assert.equal(macDirs.includes('/opt/homebrew/bin'), true);
  assert.equal(macDirs.includes('/opt/local/bin'), true);
  assert.equal(macDirs.includes('/Users/alice/.nix-profile/bin'), true);

  const linuxDirs = candidateDirs({
    platform: 'linux',
    homedir: '/home/bob',
    fsImpl: {
      existsSync: () => true,
      readdirSync: (dir) => (dir === '/usr/local/texlive' ? ['2022', '2024'] : [])
    }
  });
  assert.ok(linuxDirs.indexOf('/usr/local/texlive/2024/bin/x86_64-linux') < linuxDirs.indexOf('/usr/local/texlive/2022/bin/x86_64-linux'));
  assert.equal(linuxDirs.includes('/home/bob/.TinyTeX/bin/aarch64-linux'), true);
  assert.equal(linuxDirs.includes('/usr/bin'), true);

  // 3. captureLoginShellEnv
  let spawnedOnWin = false;
  assert.deepEqual(
    captureLoginShellEnv({ platform: 'win32', execFileSyncImpl: () => { spawnedOnWin = true; return ''; } }),
    {}
  );
  assert.equal(spawnedOnWin, false);

  const noisyOut = 'Welcome to zsh!\n__TEXORA_ENV_START__\0PATH=/opt/tex:/usr/bin\0TEXINPUTS=/my/sty//:\0TEXMFHOME=/Users/a/texmf\0BIBINPUTS=\0__TEXORA_ENV_END__\0bye\n';
  const captured = captureLoginShellEnv({
    platform: 'darwin',
    shell: '/bin/zsh',
    execFileSyncImpl: () => noisyOut
  });
  assert.deepEqual(captured, {
    PATH: '/opt/tex:/usr/bin',
    TEXINPUTS: '/my/sty//:',
    TEXMFHOME: '/Users/a/texmf'
  });
  assert.deepEqual(captureLoginShellEnv({ platform: 'linux', execFileSyncImpl: () => { throw new Error('ETIMEDOUT'); } }), {});
  assert.deepEqual(captureLoginShellEnv({ platform: 'linux', execFileSyncImpl: () => 'garbage no sentinels' }), {});

  // 4. splitSearchPaths, mergeKpathseaVar, _buildEnv, refreshEnv, MIKTEX_AUTOINSTALL
  assert.deepEqual(
    splitSearchPaths('C:\\sty\\a;D:\\sty\\b\n"E:\\My TeX\\c"', 'win32'),
    ['C:\\sty\\a', 'D:\\sty\\b', 'E:\\My TeX\\c']
  );
  assert.deepEqual(splitSearchPaths('/a//:/b\n/c', 'linux'), ['/a//', '/b', '/c']);
  assert.equal(mergeKpathseaVar('', '', 'linux'), undefined);
  assert.equal(mergeKpathseaVar('/custom/sty//', '/inherited/sty', 'linux'), '/custom/sty//:/inherited/sty:');
  assert.equal(mergeKpathseaVar('C:\\sty', 'D:\\more', 'win32'), 'C:\\sty;D:\\more;');

  const tmp = makeTempDir('texora-texenv-');
  try {
    // 5. info() + distro isolation + external tools (uses host platform conventions so real temp paths work on Windows & POSIX)
    const hostPlatform = process.platform;
    const isHostWin = hostPlatform === 'win32';
    const hostDelim = isHostWin ? ';' : ':';
    const hostBin = (name) => (isHostWin ? (name === 'tlmgr' ? 'tlmgr.bat' : `${name}.exe`) : name);
    const tlBin = path.join(tmp, 'texlive', '2025', 'bin', isHostWin ? 'windows' : 'x86_64-linux');
    const extBin = path.join(tmp, 'ext-bin');
    const extraPathDir = isHostWin ? 'C:\\extra\\texbin' : '/extra/texbin';
    const macroDir = isHostWin ? 'C:\\my\\macros\\' : '/my/macros//';
    const bibDir = isHostWin ? 'C:\\my\\bibs' : '/my/bibs';
    const bstDir = isHostWin ? 'C:\\my\\bst' : '/my/bst';
    const texmfHome = isHostWin ? 'C:\\Users\\u\\texmf' : '/home/u/texmf';
    fs.mkdirSync(tlBin, { recursive: true });
    fs.mkdirSync(extBin, { recursive: true });
    for (const f of ['xelatex', 'latex', 'tlmgr', 'makeindex', 'makeglossaries', 'makeglossaries-lite', 'xindy', 'bibtex8', 'dvipdfmx']) {
      fs.writeFileSync(path.join(tlBin, hostBin(f)), isHostWin ? '' : '#!/bin/sh\n');
    }
    for (const f of ['mpm', 'dvips', 'perl', 'ps2pdf']) {
      fs.writeFileSync(path.join(extBin, hostBin(f)), isHostWin ? '' : '#!/bin/sh\n');
    }
    const store = makeMockStore({
      'tex.binPath': tlBin,
      'tex.extraPath': extraPathDir,
      'tex.texinputs': macroDir,
      'tex.bibinputs': bibDir,
      'tex.bstinputs': bstDir,
      'build.miktexAutoInstall': 'always',
      'build.autoInstallMissing': 'ask'
    });
    const env = new TexEnv(store, tmp, {
      platform: hostPlatform,
      env: { PATH: extBin, TEXMFHOME: texmfHome },
      candidateDirs: () => []
    });
    const info = env.detect();
    assert.equal(info.distro, 'texlive');
    assert.equal(info.engines.xelatex, true);
    assert.equal(info.engines.latex, true);
    assert.equal(info.tools.makeindex, path.join(tlBin, hostBin('makeindex')));
    assert.equal(info.tools.makeglossariesLite, path.join(tlBin, hostBin('makeglossaries-lite')));
    assert.equal(info.tools.dvipdfmx, path.join(tlBin, hostBin('dvipdfmx')));
    // Distro isolation: mpm & dvips from extBin MUST NOT leak in
    assert.equal(env.get('mpm'), '');
    assert.equal(env.get('dvips'), '');
    // External tools perl & ps2pdf ARE found from extBin
    assert.equal(env.get('perl'), path.join(extBin, hostBin('perl')));
    assert.equal(env.get('ps2pdf'), path.join(extBin, hostBin('ps2pdf')));

    // _buildEnv & refreshEnv
    assert.equal(env.env.TEXINPUTS, `${macroDir}${hostDelim}`);
    assert.equal(env.env.BIBINPUTS, `${bibDir}${hostDelim}`);
    assert.equal(env.env.BSTINPUTS, `${bstDir}${hostDelim}`);
    assert.equal(env.env.TEXMFHOME, texmfHome);
    assert.equal(env.env.PATH.startsWith(`${tlBin}${hostDelim}${extraPathDir}${hostDelim}`), true);
    assert.equal(env.env.MIKTEX_AUTOINSTALL, '1');

    store.set('build.miktexAutoInstall', 'follow');
    store.set('build.autoInstallMissing', 'ask');
    env.refreshEnv();
    assert.equal(env.env.MIKTEX_AUTOINSTALL, '0');

    store.set('build.autoInstallMissing', 'auto');
    env.refreshEnv();
    assert.equal(env.env.MIKTEX_AUTOINSTALL, '1');

    store.set('build.miktexAutoInstall', 'never');
    env.refreshEnv();
    assert.equal(env.env.MIKTEX_AUTOINSTALL, '0');

    // Never allow '2'
    store.set('build.miktexAutoInstall', '2');
    env.refreshEnv();
    assert.equal(env.env.MIKTEX_AUTOINSTALL, '1');

    // 6. Windows tlperl, ps2pdf.bat, tlmgr.exe detection
    const winTlBin = path.join(tmp, 'win-texlive', '2025', 'bin', 'windows');
    const winTlPerl = path.join(tmp, 'win-texlive', '2025', 'tlpkg', 'tlperl', 'bin');
    fs.mkdirSync(winTlBin, { recursive: true });
    fs.mkdirSync(winTlPerl, { recursive: true });
    fs.writeFileSync(path.join(winTlBin, 'xelatex.exe'), '');
    fs.writeFileSync(path.join(winTlBin, 'ps2pdf.bat'), '');
    fs.writeFileSync(path.join(winTlBin, 'tlmgr.exe'), '');
    fs.writeFileSync(path.join(winTlPerl, 'perl.exe'), '');
    const winStore = makeMockStore({ 'tex.binPath': winTlBin });
    const winEnv = new TexEnv(winStore, tmp, {
      platform: 'win32',
      env: { PATH: '' },
      candidateDirs: () => []
    });
    winEnv.detect();
    assert.equal(winEnv.distro, 'texlive');
    assert.equal(winEnv.get('perl'), path.join(winTlPerl, 'perl.exe'));
    assert.equal(winEnv.get('ps2pdf'), path.join(winTlBin, 'ps2pdf.bat'));
    assert.equal(winEnv.get('tlmgr'), path.join(winTlBin, 'tlmgr.exe'));

    // 6b. External tools: user env.PATH MUST take precedence over fallback candidateDirs
    const userPerlDir = path.join(tmp, 'user-custom-perl');
    const fallbackPerlDir = path.join(tmp, 'fallback-usr-bin');
    fs.mkdirSync(userPerlDir, { recursive: true });
    fs.mkdirSync(fallbackPerlDir, { recursive: true });
    fs.writeFileSync(path.join(userPerlDir, hostBin('perl')), isHostWin ? '' : '#!/bin/sh\n');
    fs.writeFileSync(path.join(fallbackPerlDir, hostBin('perl')), isHostWin ? '' : '#!/bin/sh\n');
    const precEnv = new TexEnv(makeMockStore({ 'tex.binPath': tlBin }), tmp, {
      platform: hostPlatform,
      env: { PATH: userPerlDir },
      candidateDirs: () => [fallbackPerlDir]
    });
    precEnv.detect();
    assert.equal(precEnv.get('perl'), path.join(userPerlDir, hostBin('perl')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 7. parseMpmFindPackage & parseTlmgrFileSearch
  assert.equal(parseMpmFindPackage('ieeetran\n', 'IEEEtran.cls'), 'ieeetran');
  assert.equal(parseMpmFindPackage('mpm: warning something\notherpkg\nalgorithm\n', 'algorithm.sty'), 'algorithm');
  const tlmgrOut = [
    'tlmgr: package repository https://ctan.org/systems/texlive/tlnet',
    'collection-latexextra:',
    '  texmf-dist/doc/latex/algo/algorithm.sty',
    'doconlypkg:',
    '  texmf-dist/doc/latex/doconly/algorithm.sty',
    'algorithms:',
    '  texmf-dist/tex/latex/algorithms/algorithm.sty'
  ].join('\n');
  assert.equal(parseTlmgrFileSearch(tlmgrOut, 'algorithm.sty'), 'algorithms');

  // 8. resolvePackageForFile & installPackage with mocked ./run (incl. security injection rejection)
  const mockTmp = makeTempDir('texora-texenv-pkg-');
  const calls = [];
  let nextOutputs = [];
  const origLoad = Module._load;
  const texenvPath = require.resolve('../electron/lib/texenv');
  const savedCache = require.cache[texenvPath];
  try {
    delete require.cache[texenvPath];
    Module._load = function (req, parent, isMain) {
      if (req === './run' && parent?.filename === texenvPath) {
        return {
          run: async (exe, args) => {
            calls.push({ exe, args });
            return nextOutputs.shift() || { code: 0, output: '' };
          },
          capture: async () => ''
        };
      }
      return origLoad.apply(this, arguments);
    };
    const { TexEnv: MockTexEnv } = require('../electron/lib/texenv');

    const tl = path.join(mockTmp, 'texlive', 'bin');
    const mk = path.join(mockTmp, 'miktex', 'bin');
    fs.mkdirSync(tl, { recursive: true });
    fs.mkdirSync(mk, { recursive: true });
    fs.writeFileSync(path.join(tl, 'xelatex'), '');
    fs.writeFileSync(path.join(tl, 'tlmgr'), '');
    fs.writeFileSync(path.join(mk, 'xelatex'), '');
    fs.writeFileSync(path.join(mk, 'mpm'), '');

    // TeX Live filename resolution + install
    const sTl = makeMockStore({ 'tex.binPath': tl, 'build.autoInstallMissing': 'ask' });
    const eTl = new MockTexEnv(sTl, mockTmp, { platform: 'linux', env: { PATH: '' }, candidateDirs: () => [] });
    eTl.detect();
    nextOutputs = [
      { code: 0, output: 'algorithms:\n  texmf-dist/tex/latex/algorithms/algorithm.sty\n' },
      { code: 0, output: 'installed' }
    ];
    const rTl = await eTl.installPackage('algorithm.sty');
    assert.equal(rTl.ok, true);
    assert.equal(rTl.package, 'algorithms');
    assert.deepEqual(calls[0].args, ['search', '--global', '--file', '/algorithm.sty']);
    assert.deepEqual(calls[1].args, ['install', 'algorithms']);

    // Lowercase stem fallback when search fails
    calls.length = 0;
    nextOutputs = [{ code: 1, output: 'not found' }, { code: 0, output: 'ok' }];
    const rFallback = await eTl.installPackage('MyPkg.def');
    assert.equal(rFallback.ok, true);
    assert.equal(rFallback.package, 'mypkg');
    assert.deepEqual(calls[1].args, ['install', 'mypkg']);

    // MiKTeX filename resolution + install
    calls.length = 0;
    const sMk = makeMockStore({ 'tex.binPath': mk, 'build.autoInstallMissing': 'ask' });
    const eMk = new MockTexEnv(sMk, mockTmp, { platform: 'linux', env: { PATH: '' }, candidateDirs: () => [] });
    eMk.detect();
    nextOutputs = [
      { code: 0, output: 'ieeetran\n' },
      { code: 0, output: 'ok' }
    ];
    const rMk = await eMk.installPackage('IEEEtran.cls');
    assert.equal(rMk.ok, true);
    assert.equal(rMk.package, 'ieeetran');
    assert.deepEqual(calls[0].args, ['--find-package=IEEEtran.cls']);
    assert.deepEqual(calls[1].args, ['--install', 'ieeetran']);

    // Security / command-injection / non-string / prototype-key rejection (ZERO subprocess calls)
    calls.length = 0;
    for (const bad of [
      '../foo.sty', 'a/b.sty', 'a\\b.sty', '--help',
      'foo.sty;id', 'foo & echo 1', '%PATH%', 'foo"bar', 'foo\nbar', 'a..b', '',
      'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty', '__proto__',
      Object.create(null), Symbol('pkg'), ['amsmath'], 12345, null, undefined
    ]) {
      const resolvedBad = await eTl.resolvePackageForFile(bad);
      assert.equal(resolvedBad, '', `resolvePackageForFile must reject: ${typeof bad === 'symbol' ? bad.toString() : String(bad?.constructor ? bad : '[null-proto]')}`);
      const rBad = await eTl.installPackage(bad);
      assert.equal(rBad.ok, false, `installPackage must reject: ${typeof bad === 'symbol' ? bad.toString() : String(bad?.constructor ? bad : '[null-proto]')}`);
    }
    assert.equal(calls.length, 0, 'rejected inputs must trigger 0 subprocess calls');

    // Policy 'never' short-circuits BEFORE resolvePackageForFile (0 calls)
    sTl.set('build.autoInstallMissing', 'never');
    const rNever = await eTl.installPackage('algorithm.sty');
    assert.equal(rNever.ok, false);
    assert.equal(calls.length, 0);
  } finally {
    Module._load = origLoad;
    if (savedCache) require.cache[texenvPath] = savedCache;
    else delete require.cache[texenvPath];
    fs.rmSync(mockTmp, { recursive: true, force: true });
  }
}

async function testCompilerLatexmkAndShellEscape() {
  const {
    parseLatexmkrcText,
    extractLatexmkTargetPdfs,
    SHELL_ESCAPE_LOG_RE,
    LATEXMK_UP_TO_DATE_RE
  } = require('../electron/lib/compiler');

  // 1. Standard TeX Live / LuaTeX / package Info banners must NEVER match SHELL_ESCAPE_LOG_RE
  const benignLogs = [
    'This is pdfTeX, Version 3.141592653-2.6-1.40.26 (TeX Live 2025)\n restricted \\write18 enabled.\nentering extended mode',
    'This is XeTeX, Version 3.141592653-2.6-0.999996 (TeX Live 2025)\n \\write18 enabled.\nentering extended mode',
    'Package shellesc Info: Restricted shell escape is enabled on input line 15.',
    'Package pdftexcmds Info: \\pdf@shellescape is 2 on input line 98.',
    'runsystem(repstopdf --outfile=fig-eps-converted-to.pdf fig.eps)...executed safely (allowed).',
    'runsystem(uname -s > "main.w18")...disabled (restricted).',
    'Overfull \\hbox (4.2pt too wide) in paragraph at lines 42--45\n[]\\OT1/cmr/m/n/10 Discussing --enable-write18 and -shell-escape flags in prose.'
  ];
  for (const log of benignLogs) {
    assert.equal(SHELL_ESCAPE_LOG_RE.test(log), false, `benign log must NOT trigger SHELL_ESCAPE_LOG_RE:\n${log}`);
  }

  // 2. Genuine shell-escape errors/warnings MUST match SHELL_ESCAPE_LOG_RE
  const genuineErrors = [
    '! Package minted Error: You must invoke LaTeX with the -shell-escape flag.',
    '! Package minted Error: You must invoke LaTeX with the --enable-write18 flag.',
    '! Package auto-pst-pdf Error: "shell escape" (or "write18") is not enabled: auto-pst-pdf will not work!',
    '! Package epstopdf Error: Shell escape feature is not enabled.',
    'Package gnuplottex Warning: Shell escape not enabled, gnuplot will not be run.',
    "! Package tikz Error: Sorry, the system call 'pdflatex -halt-on-error' did NOT result in a usable output file.\nFor pdflatex, this is 'pdflatex -shell-escape'.",
    "! Package svg Error: File 'diagram_svg-tex.pdf' is missing.\nDid you run LaTeX with the -shell-escape flag?"
  ];
  for (const errLog of genuineErrors) {
    assert.equal(SHELL_ESCAPE_LOG_RE.test(errLog), true, `genuine shell-escape diagnostic must match SHELL_ESCAPE_LOG_RE:\n${errLog}`);
  }

  // 3. latexmk up-to-date output & target PDF extraction (including paths with spaces)
  const mkUpToDateOut = [
    'Rc files read (in order):',
    '  ./.latexmkrc',
    'Latexmk: This is Latexmk, John Collins, 9 March 2026. Version 4.88.',
    "Latexmk: Nothing to do for 'main.tex'.",
    'Latexmk: All targets (build/main.pdf) are up-to-date'
  ].join('\n');
  assert.equal(LATEXMK_UP_TO_DATE_RE.test(mkUpToDateOut), true);
  const baseWithSpaces = path.resolve('/tmp/Compound BSDE with Deep Signature/arxiv');
  assert.deepEqual(
    extractLatexmkTargetPdfs(mkUpToDateOut, baseWithSpaces),
    [path.join(baseWithSpaces, 'build', 'main.pdf')]
  );

  // 4. parseLatexmkrcText supports our/my and ||= / //= and setsOutDir
  const rc1 = parseLatexmkrcText("our $pdf_mode = 1; our $out_dir ||= 'build';\n");
  assert.equal(rc1.pdfMode, 1);
  assert.equal(rc1.outDir, 'build');
  assert.equal(rc1.setsOutDir, true);
  const rcDynamic = parseLatexmkrcText('$out_dir = "$ENV{BUILD_OUT}";\n');
  assert.equal(rcDynamic.outDir, '');
  assert.equal(rcDynamic.setsOutDir, true);
}

(async () => {
  await testFsops();
  await testSearchAndHistory();
  await testStore();
  await testRun();
  await testCodeTools();
  await testTexEnv();
  await testCompilerLatexmkAndShellEscape();
  console.log('test-fsops-and-texenv: PASS');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
