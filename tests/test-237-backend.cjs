'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { ProjectService } = require('../electron/lib/fsops');
const { History } = require('../electron/lib/history');
const { GitService } = require('../electron/lib/git');
const { Compiler } = require('../electron/lib/compiler');

async function withTmpDir(prefix, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function makeStore() {
  const map = new Map();
  return {
    get: (k, def) => (map.has(k) ? map.get(k) : def),
    set: (k, v) => map.set(k, v)
  };
}

(async () => {
  // 1. P1-2 & P1-4: fsops atomic write, moveInto overwrite guard, createFile & saveImage subdir dedupe
  await withTmpDir('texora-237-fsops-', async (root) => {
    const svc = new ProjectService(makeStore());
    await svc.open(root);

    // Atomic write creates file and leaves no .texora-tmp- debris
    const mainFile = path.join(root, 'main.tex');
    await svc.write(mainFile, '\\documentclass{article}\nHello\n');
    assert.equal(fs.readFileSync(mainFile, 'utf8'), '\\documentclass{article}\nHello\n');
    await svc.write(mainFile, '\\documentclass{article}\nUpdated\n');
    assert.equal(fs.readFileSync(mainFile, 'utf8'), '\\documentclass{article}\nUpdated\n');
    const leftoverTmp = fs.readdirSync(root).filter((n) => n.includes('.texora-tmp-'));
    assert.equal(leftoverTmp.length, 0, 'atomic write must not leave temp files behind');

    // createFile deduplication preserves subdirectory
    const sub1 = await svc.createFile(root, 'sections/intro.tex', 'first');
    const sub2 = await svc.createFile(root, 'sections/intro.tex', 'second');
    assert.equal(path.relative(root, sub1).split(path.sep).join('/'), 'sections/intro.tex');
    assert.equal(path.relative(root, sub2).split(path.sep).join('/'), 'sections/intro-1.tex');
    assert.equal(fs.readFileSync(sub1, 'utf8'), 'first');
    assert.equal(fs.readFileSync(sub2, 'utf8'), 'second');

    // saveImage deduplication preserves subdirectory
    const pngBase64 = 'data:image/png;base64,' + Buffer.from([137, 80, 78, 71]).toString('base64');
    const img1 = await svc.saveImage(root, 'figures/plot.png', pngBase64);
    const img2 = await svc.saveImage(root, 'figures/plot.png', pngBase64);
    assert.equal(path.relative(root, img1.path).split(path.sep).join('/'), 'figures/plot.png');
    assert.equal(path.relative(root, img2.path).split(path.sep).join('/'), 'figures/plot-1.png');

    // moveInto refuses to silently overwrite existing file of same name
    const dupSrc = path.join(root, 'intro.tex');
    await fsp.writeFile(dupSrc, 'other', 'utf8');
    await assert.rejects(svc.moveInto(dupSrc, path.join(root, 'sections')), /已存在同名项/);
    assert.equal(fs.readFileSync(sub1, 'utf8'), 'first', 'existing target file must remain intact');

    // moveInto refuses moving folder into its own descendant
    const nestedDir = path.join(root, 'sections', 'sub');
    await fsp.mkdir(nestedDir, { recursive: true });
    await assert.rejects(svc.moveInto(path.join(root, 'sections'), nestedDir), /自身或其子目录/);

    svc.stopWatch();
  });

async function waitFor(predicate, timeoutMs = 3000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(predicate());
}

  // 2. P0-8 backend: fs.watch batches multiple changed paths in debounce window
  await withTmpDir('texora-237-watch-', async (root) => {
    const svc = new ProjectService(makeStore());
    await svc.open(root);
    const events = [];
    svc.on('changed', (payload) => events.push(payload));

    await fsp.writeFile(path.join(root, 'a.tex'), 'A', 'utf8');
    await fsp.writeFile(path.join(root, 'b.tex'), 'B', 'utf8');

    const collect = () => {
      const allFiles = new Set();
      for (const ev of events) {
        if (Array.isArray(ev.files)) for (const f of ev.files) allFiles.add(path.basename(f));
        else if (ev.file) allFiles.add(path.basename(ev.file));
      }
      return allFiles;
    };
    await waitFor(() => {
      const s = collect();
      return s.has('a.tex') && s.has('b.tex');
    }, 3000);
    svc.stopWatch();

    const allFiles = collect();
    assert.ok(allFiles.has('a.tex') && allFiles.has('b.tex'), `expected both a.tex and b.tex in watch payload, got: ${[...allFiles]}`);
  });

  // 3. P1-2: History atomic writes leave no temp files and persist index cleanly
  await withTmpDir('texora-237-history-', async (dir) => {
    const projRoot = path.join(dir, 'proj');
    const histBase = path.join(dir, 'hist');
    await fsp.mkdir(projRoot, { recursive: true });
    const h = new History(projRoot, histBase);
    h.setRoot(projRoot, 14);

    const f = path.join(projRoot, 'main.tex');
    const id1 = h.snapshot(f, 'v1', 'save');
    const id2 = h.snapshot(f, 'v2', 'build');
    assert.ok(id1 && id2);

    const h2 = new History(projRoot, histBase);
    h2.setRoot(projRoot, 14);
    assert.equal(h2.list().length, 2);
    assert.equal(h2.read(id2).content, 'v2');
    const tmpFiles = fs.readdirSync(h.dir).filter((n) => n.includes('.tmp-'));
    assert.equal(tmpFiles.length, 0);
  });

  // 4. P1-3: Git status & diff handle Chinese filenames, renames, and reject option-like branch names
  await withTmpDir('texora-237-git-', async (root) => {
    const svc = { root };
    const git = new GitService(svc);
    if (git.available) {
      execFileSync(git.exe, ['init'], { cwd: root, stdio: 'ignore' });
      execFileSync(git.exe, ['config', 'user.email', 'test@texora.local'], { cwd: root, stdio: 'ignore' });
      execFileSync(git.exe, ['config', 'user.name', 'TeXora Test'], { cwd: root, stdio: 'ignore' });

      // Create & commit a Chinese-named file and an ASCII file to test rename
      const cjkRel = '中文/引言.tex';
      await fsp.mkdir(path.join(root, '中文'), { recursive: true });
      await fsp.writeFile(path.join(root, cjkRel), '第一版\n', 'utf8');
      await fsp.writeFile(path.join(root, 'old.tex'), 'hello\n', 'utf8');
      execFileSync(git.exe, ['add', '-A'], { cwd: root, stdio: 'ignore' });
      execFileSync(git.exe, ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });

      // Modify Chinese file, add another untracked Chinese file, and rename old.tex -> new.tex
      await fsp.writeFile(path.join(root, cjkRel), '第二版\n', 'utf8');
      await fsp.writeFile(path.join(root, '附录.tex'), '附\n', 'utf8');
      execFileSync(git.exe, ['mv', 'old.tex', 'new.tex'], { cwd: root, stdio: 'ignore' });

      const st = await git.status();
      assert.equal(st.ok, true);
      assert.equal(st.repo, true);

      const cjkEntry = st.files.find((f) => f.file === cjkRel);
      assert.ok(cjkEntry, `Chinese path must be unquoted in git.status(), got: ${JSON.stringify(st.files)}`);
      const untrackedCjk = st.files.find((f) => f.file === '附录.tex');
      assert.ok(untrackedCjk && untrackedCjk.untracked);
      const renamedEntry = st.files.find((f) => f.file === 'new.tex');
      assert.ok(renamedEntry && renamedEntry.origFile === 'old.tex', `rename entry must parse new path + origFile, got: ${JSON.stringify(renamedEntry)}`);

      // Diff and stage on Chinese filename succeed
      const d = await git.diff(cjkRel, false);
      assert.equal(d.ok, true);
      assert.match(d.diff, /第二版/);
      const staged = await git.stage(cjkRel);
      assert.equal(staged.ok, true);

      // Checkout rejects option-like branch name
      const badCheckout = await git.checkout('--help');
      assert.equal(badCheckout.ok, false);
    }
  });

  // 5. P0-6 & P0-7: Compiler synchronous lock prevents concurrent build races & retry loop drains queue once
  await withTmpDir('texora-237-compiler-', async (root) => {
    const mainTex = path.join(root, 'main.tex');
    await fsp.writeFile(mainTex, '\\documentclass{article}\n\\begin{document}Hi\\end{document}\n', 'utf8');

    const statusEvents = [];
    const store = { get: (_k, def) => def };
    const project = { root, rootFile: mainTex, revision: 1 };
    const tex = { get: () => '', env: {}, detect: () => {} };
    const compiler = new Compiler({
      store,
      project,
      tex,
      history: null,
      send: (ev, payload) => {
        if (ev === 'build:status') statusEvents.push(payload.state);
      },
      fallbackCacheRoot: root
    });

    // Simulate slow _buildOnce (with retry on first invocation) to verify:
    // (a) concurrent build() calls during setup await are queued, never executed concurrently
    // (b) retry loop keeps running=true and emits idle only once after retries finish
    let activeCount = 0;
    let maxConcurrent = 0;
    let calls = 0;
    compiler._buildOnce = async (opts, _token, onRunning) => {
      activeCount++;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      calls++;
      if (onRunning) onRunning((ev, p) => { if (ev === 'build:status') statusEvents.push(p.state); });
      await new Promise((r) => setTimeout(r, 30));
      try {
        if (calls === 1) {
          return { _retryOptions: { ...opts, retried: true, _autoInstallAttempts: 1 } };
        }
        return { ok: true, tag: opts.tag || 'default', retried: Boolean(opts.retried) };
      } finally {
        activeCount--;
      }
    };

    const p1 = compiler.build({ tag: 'first' });
    const p2 = compiler.build({ tag: 'second' });
    const p3 = compiler.build({ tag: 'third' });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.ok, true);
    assert.equal(r1.retried, true, 'first build must have looped through retry');
    assert.equal(r2.queued, true, 'second concurrent build must be queued synchronously');
    assert.equal(r3.queued, true, 'third concurrent build must be queued synchronously');
    assert.equal(maxConcurrent, 1, 'builds must never overlap concurrently');

    // Wait for queued builds to drain
    await waitFor(() => calls >= 4 && !compiler.running && statusEvents.filter((s) => s === 'idle').length >= 3, 3000);
    assert.equal(calls, 4, 'expected 2 attempts for first (with retry) + 1 for second + 1 for third');
    assert.equal(maxConcurrent, 1, 'queued builds must execute strictly sequentially');
    assert.equal(compiler.running, false);
    assert.equal(statusEvents.filter((s) => s === 'idle').length, 3, 'idle emitted exactly once per build() call (not twice on retry)');
  });

  // 6. P1-1: Static check that main.js stops active processes on quit and run.js handles taskkill error
  {
    const mainJs = fs.readFileSync(path.resolve('electron/main.js'), 'utf8');
    assert.match(mainJs, /compiler\.stop\(\)/);
    assert.match(mainJs, /_mirrorCompiler\?\.stop/);
    assert.match(mainJs, /will-quit/);
    const runJs = fs.readFileSync(path.resolve('electron/lib/run.js'), 'utf8');
    assert.match(runJs, /killer\.on\('error'/);
  }

  console.log('PASS v2.3.7 backend fixes: fsops atomic/watch/move/dedupe, history atomic, git CJK/rename, compiler lock/retry queue, quit teardown.');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
