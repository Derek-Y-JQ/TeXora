'use strict';
// Two project windows in one real Electron process.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const base = path.resolve('.tmp/multi-window');
fs.rmSync(base, { recursive: true, force: true });
const mkProject = (name, body = name) => {
  const root = path.join(base, name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'main.tex'), `\\documentclass{article}\n\\begin{document}${body}\\end{document}\n`);
  return root;
};
const A = mkProject('Alpha'), B = mkProject('Beta', '中文 Beta'), C = mkProject('Gamma');
const profile = path.join(base, 'profile');
fs.mkdirSync(profile, { recursive: true });
const settings = { migrations: { welcomeOnLaunch202: true }, build: { buildOnSave: false, livePreview: false }, tex: {} };

// Stand-in engines record which project they were run for (POSIX only).
const engines = path.join(base, 'bin'), engineLog = path.join(base, 'engines.log');
const canBuild = process.platform !== 'win32';
if (canBuild) {
  fs.mkdirSync(engines);
  for (const name of ['xelatex', 'pdflatex', 'lualatex', 'latex']) {
    fs.writeFileSync(path.join(engines, name), `#!/bin/sh
case "$*" in *--version*) echo "${name} test"; exit 0;; esac
for a in "$@"; do case "$a" in -output-directory=*) out="\${a#*=}";; -jobname=*) job="\${a#*=}";; esac; done
case "$*" in *main*) echo "start ${name} $PWD" >> "${engineLog}"; sleep 1; echo "end ${name} $PWD" >> "${engineLog}";; esac
printf '%%PDF-1.4\\n%%%%EOF\\n' > "\${out:-.}/\${job:-main}.pdf"
echo "Output written on main.pdf (1 page)." | tee "\${out:-.}/\${job:-main}.log"
`, { mode: 0o755 });
  }
  settings.tex.binPath = engines;
}
fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify(settings));
process.env.TEXORA_USER_DATA = profile;
require('../electron/main');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(label, fn) {
  for (let i = 0; i < 150; i++) {
    try { const v = await fn(); if (v) return v; } catch {}
    await sleep(80);
  }
  throw Error('Timed out: ' + label);
}
const wins = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
const js = (win, code) => win.webContents.executeJavaScript(code, true);
const loaded = (win) => until('window loads', () => js(win, '!!window.__texora?.editor?.editor && document.body.classList.contains("ready")'));
const rootOf = (win) => js(win, 'window.__texora.state.project.root');
async function newWindow(before, label) {
  const win = await until(label, () => wins().find((w) => !before.includes(w)));
  await loaded(win);
  return win;
}

app.whenReady().then(async () => {
  const one = await until('first window', () => wins()[0]);
  await loaded(one);
  await js(one, `window.__texora.app.openProject(${JSON.stringify(A)})`);
  assert.equal(await rootOf(one), A);

  // Ctrl+Shift+N opens an empty window; the first keeps its project.
  await js(one, `window.dispatchEvent(new KeyboardEvent('keydown',{key:'N',ctrlKey:true,shiftKey:true,cancelable:true}))`);
  const two = await newWindow([one], 'Ctrl+Shift+N window');
  assert.equal(await rootOf(two), '');
  await js(two, `window.__texora.app.openProject(${JSON.stringify(B)})`);
  assert.equal(await rootOf(two), B);
  assert.equal(await rootOf(one), A);
  assert.equal(await js(one, 'window.texora.project.info().then(p=>p.root)'), A);
  assert.equal(await js(two, 'window.texora.project.info().then(p=>p.root)'), B);
  await until('recent list reaches the other window', () => js(one, `window.__texora.state.project.recent.some(r=>r.path===${JSON.stringify(B)})`));

  // Each window keeps the engine detected for its own project.
  await until('Beta uses XeLaTeX', () => js(two, 'window.__texora.state.settings.build.engine==="xelatex"'));
  await js(one, 'window.texora.settings.set("build.engine","pdflatex")');
  await js(two, 'window.texora.settings.set("build.engine","xelatex")');
  await sleep(200);
  assert.equal(await js(one, 'window.__texora.state.settings.build.engine'), 'pdflatex');
  assert.equal(await js(two, 'window.__texora.state.settings.build.engine'), 'xelatex');

  // Disk changes and builds are reported only to the window that owns the project.
  for (const win of [one, two]) await js(win, `window.seen=[];window.done=[];window.texora.project.onFsChange(e=>window.seen.push(...e.files));window.texora.build.onDone(r=>window.done.push(r.projectRoot||r.rootFile));0`);
  fs.writeFileSync(path.join(A, 'note.tex'), 'a');
  await until('Alpha change', () => js(one, 'window.seen.length>0'));
  assert.equal(await js(two, 'window.seen.length'), 0);
  if (canBuild) {
    await js(one, 'window.texora.tex.refresh()');
    const [ra, rb] = await Promise.all([js(one, 'window.texora.build.run({})'), js(two, 'window.texora.build.run({})')]);
    assert.ok(ra.pdf.startsWith(A), 'Alpha PDF: ' + JSON.stringify(ra).slice(0, 600));
    assert.ok(rb.pdf.startsWith(B), 'Beta PDF: ' + JSON.stringify(rb).slice(0, 600));
    const log = fs.readFileSync(engineLog, 'utf8').trim().split('\n');
    assert.ok(log.includes('start pdflatex ' + A) && log.includes('start xelatex ' + B), log.join('\n'));
    assert.ok(log[0].startsWith('start') && log[1].startsWith('start'), 'the two builds run side by side:\n' + log.join('\n'));
    const done = await Promise.all([one, two].map((win) => js(win, 'window.done')));
    assert.ok(done[0].every((p) => p.startsWith(A)) && done[1].every((p) => p.startsWith(B)), JSON.stringify(done));
  }

  // Overleaf handlers reach this window's own connection.
  assert.equal((await js(one, 'window.texora.overleaf.liveState()')).status, 'disconnected');
  assert.doesNotMatch(String((await js(one, 'window.texora.overleaf.liveApplyChanges("x",[],"")')).error), /is not defined/);

  // A project that is already open is not opened twice, whichever way it is asked for.
  await js(two, `window.__texora.app.openProject(${JSON.stringify(A)})`);
  assert.equal(await rootOf(two), B);
  assert.equal((await js(two, `window.texora.project.open(${JSON.stringify(A)})`)).focusedOther, true);
  await js(two, `window.texora.window.openProject(${JSON.stringify(A)})`);
  assert.equal(wins().length, 2);
  assert.equal((await js(two, `window.texora.window.openProject(${JSON.stringify(path.join(base, 'missing'))})`)).ok, false);
  assert.equal(wins().length, 2, 'a failed open leaves no window behind');

  // Files opened from the system: owner window first, otherwise a new window.
  app.emit('second-instance', {}, [], base, { openTargets: [path.join(A, 'note.tex')] });
  await until('note.tex opens in Alpha', () => js(one, `window.__texora.state.activePath===${JSON.stringify(path.join(A, 'note.tex'))}`));
  app.emit('second-instance', {}, [], base, { openTargets: [path.join(C, 'main.tex')] });
  const three = await newWindow([one, two], 'window for Gamma');
  assert.equal(await rootOf(three), C);
  await until('Gamma main.tex opens', () => js(three, `window.__texora.state.activePath===${JSON.stringify(path.join(C, 'main.tex'))}`));
  assert.equal(await rootOf(one), A);
  assert.equal(await rootOf(two), B);

  // Closing one window leaves the others working, and its project can be opened again.
  one.focus();
  await sleep(300);
  await js(one, `document.querySelector('#projectPill').click()`);
  await sleep(200);
  fs.mkdirSync('.capture', { recursive: true });
  fs.writeFileSync('.capture/multi-window-menu.png', (await one.webContents.capturePage()).toPNG());
  three.close();
  await until('Gamma closes', () => three.isDestroyed());
  assert.equal((await js(two, 'window.texora.project.info()')).root, B);
  assert.equal((await js(one, `window.texora.fs.write(${JSON.stringify(path.join(A, 'note.tex'))},'b')`)).ok, true);
  await js(two, `window.texora.window.openProject(${JSON.stringify(C)})`);
  const again = await newWindow([one, two], 'Gamma reopens');
  assert.equal(await rootOf(again), C);

  fs.writeFileSync('.tmp/electron-multi-window-result.json', JSON.stringify({ ok: true }));
  console.log('PASS multi-window: isolation, side-by-side builds, no duplicate project, file routing, close and reopen.');
  app.exit(0);
}).catch((err) => { console.error(err); app.exit(1); });
