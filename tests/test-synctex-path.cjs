// Inverse search when Windows TeX writes the source path in the ANSI code page (issue 2).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const runner = require('../electron/lib/run');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'texora-synctex-'));
const log = path.join(base, 'synctex.out');
let output = '';
runner.run = async () => ({ code: 0, output, file: log });
const { Compiler } = require('../electron/lib/compiler');

const dir = path.join(base, '中文项目');
fs.mkdirSync(dir);
const rootFile = path.join(dir, 'main.tex');
const intro = path.join(dir, 'intro.tex');
for (const file of [rootFile, intro, path.join(dir, 'main.pdf')]) fs.writeFileSync(file, 'x');

const compiler = new Compiler({
  store: { get: (key, fallback) => fallback, set() {} },
  project: { root: dir, rootFile, revision: 1 },
  tex: { get: () => 'synctex', env: {} },
  fallbackCacheRoot: path.join(base, 'cache')
});
compiler.synctexPdf = () => path.join(dir, 'main.pdf');

async function inverse(input, { platform = 'win32', damaged = false } = {}) {
  const bytes = Buffer.concat([Buffer.from('SyncTeX result begin\nOutput:main.pdf\nInput:'), input, Buffer.from('\nLine:3\nColumn:-1\nSyncTeX result end\n')]);
  fs.writeFileSync(log, bytes);
  output = bytes.toString('utf8');
  if (damaged) output = output.replace('中', '\uFFFD\uFFFD');
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  try { return await compiler.synctexInverse(1, 10, 10); }
  finally { Object.defineProperty(process, 'platform', original); }
}

// "中文项目" in CP936, written out because Node has no GBK encoder.
const gbkDir = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xcf, 0xee, 0xc4, 0xbf]);
const gbk = (name) => Buffer.concat([Buffer.from('../'), gbkDir, Buffer.from(path.sep + name)]);

(async () => {
  const native = process.platform;
  for (const [name, file] of [['main.tex', rootFile], ['intro.tex', intro]]) {
    const hit = await inverse(gbk(name));
    assert.deepEqual(hit, { ok: true, file, line: 3, column: -1 }, 'CP936 path must reach the real file');
  }
  assert.equal((await inverse(Buffer.from(intro), { platform: native })).file, intro, 'UTF-8 path');
  assert.equal((await inverse(Buffer.from('./intro.tex'), { platform: native })).file, intro, 'relative path');
  assert.equal((await inverse(Buffer.from(intro), { platform: native, damaged: true })).file, intro, 'UTF-8 character split between two reads');
  for (const input of [gbk('gone.tex'), Buffer.from(path.join(dir, 'gone.tex'))]) {
    const miss = await inverse(input);
    assert.equal(miss.ok, false, 'a missing file is not a hit');
    assert.match(miss.error, /找不到 SyncTeX/);
  }

  // A failed open must not move the cursor in the file that is still showing.
  const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  const body = /async function gotoLocation[\s\S]*?\n}/.exec(source)[0];
  const moves = [];
  const ctx = { state: { activePath: 'a.tex' }, editor: { revealLine: (line) => moves.push([ctx.state.activePath, line]) } };
  const openDocument = async (file) => { if (file !== 'gone.tex') ctx.state.activePath = file; };
  const gotoLocation = new Function('ctx', 'openDocument', `${body}\nreturn gotoLocation;`)(ctx, openDocument);
  await gotoLocation({ file: 'gone.tex', line: 9 });
  assert.deepEqual(moves, []);
  await gotoLocation({ file: 'b.tex', line: 2 });
  await gotoLocation({ line: 5 });
  assert.deepEqual(moves, [['b.tex', 2], ['b.tex', 5]]);
  console.log('SyncTeX source path tests passed');
})().catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => fs.rmSync(base, { recursive: true, force: true }));
