'use strict';
/**
 * Child-process helpers.
 *
 * The harness sandbox forbids pipe-backed stdio for child processes, so every
 * command writes its combined output into a real file and we tail that file.
 * This also gives us resumable, streamable build logs for free.
 */
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

let tmpRoot = path.join(os.tmpdir(), 'texora-run');
try {
  fs.mkdirSync(tmpRoot, { recursive: true });
} catch {
  tmpRoot = os.tmpdir();
}

let counter = 0;

function commandFor(exe,args){
  if(process.platform!=='win32'||! /\.(bat|cmd)$/i.test(exe))return {exe,args,windowsVerbatimArguments:false};
  const values=[exe,...args].map(String);
  // cmd expands percent variables even inside quotes. Never interpolate those,
  // embedded quotes or newlines into a batch command; keep every value quoted.
  if(values.some(value=>/["%!\r\n\0]/.test(value)))throw Error('批处理路径或参数包含不支持的双引号、百分号、感叹号或换行');
  return {exe:process.env.ComSpec||'cmd.exe',args:['/d','/v:off','/s','/c','"'+values.map(value=>'"'+value+'"').join(' ')+'"'],windowsVerbatimArguments:true};
}

function tmpFile(tag) {
  counter += 1;
  return path.join(tmpRoot, `${tag}-${process.pid}-${Date.now()}-${counter}.log`);
}

const LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const OPEN_RETRY_DELAYS = [25, 60, 120, 200];

function isLockError(err) {
  return Boolean(err && LOCK_ERROR_CODES.has(err.code));
}

async function openOutFile(preferredPath, opts = {}) {
  const openSync = opts.openSync || fs.openSync;
  const makeTmp = opts.makeTmp || (() => tmpFile('cmd'));
  const delays = opts.delays || OPEN_RETRY_DELAYS;
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  const target = preferredPath || makeTmp();
  let lastErr;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const fd = openSync(target, 'w');
      return { fd, file: target, fellBack: false };
    } catch (err) {
      lastErr = err;
      if (!isLockError(err)) throw err;
      if (attempt < delays.length) await sleep(delays[attempt]);
    }
  }

  // Still locked after backoff: fall back to a fresh unique tmpFile('cmd')
  const fallback = makeTmp();
  try {
    const fd = openSync(fallback, 'w');
    return { fd, file: fallback, fellBack: true, fallbackReason: lastErr };
  } catch (fallbackErr) {
    if (fallbackErr && fallbackErr.code === 'ENOENT') {
      try { fs.mkdirSync(path.dirname(fallback), { recursive: true }); } catch {}
      const fd = openSync(fallback, 'w');
      return { fd, file: fallback, fellBack: true, fallbackReason: lastErr };
    }
    throw fallbackErr;
  }
}

/**
 * Run a command, redirecting stdout+stderr into one file.
 * @returns {Promise<{code:number|null, signal:string|null, output:string, file:string, timedOut:boolean}>}
 */
async function run(exe, args, options = {}) {
  const { cwd, env, timeout = 0, onChunk, onSpawn, input, stdoutOnly = false } = options;
  const requestedFile = options.outFile || tmpFile('cmd');
  let fd;
  let outFile = requestedFile;
  try {
    const opened = await openOutFile(requestedFile, {
      openSync: options._openSync,
      makeTmp: options._makeTmp,
      delays: options._openRetryDelays,
      sleep: options._sleep
    });
    fd = opened.fd;
    outFile = opened.file;
  } catch (err) {
    return { code: -1, signal: null, output: String(err), file: outFile, timedOut: false };
  }
  return new Promise((resolve) => {
    let child;
    try {
      const command=commandFor(exe,args);
      child = spawn(command.exe, command.args, {
        windowsVerbatimArguments:command.windowsVerbatimArguments,
        cwd: cwd || undefined,
        env: { ...process.env, ...(env || {}) },
        stdio: [input ? 'ignore' : 'ignore', fd, stdoutOnly ? 'ignore' : fd],
        windowsHide: true,
        detached: process.platform !== 'win32'
      });
    } catch (err) {
      try { fs.closeSync(fd); } catch {}
      resolve({ code: -1, signal: null, output: String(err), file: outFile, timedOut: false });
      return;
    }
    try { fs.closeSync(fd); } catch {}
    if (onSpawn) { try { onSpawn(child); } catch {} }

    let offset = 0;
    let tail = '';
    const flush = () => {
      try {
        const size = fs.statSync(outFile).size;
        if (size <= offset) return;
        const len = size - offset;
        const buf = Buffer.alloc(len);
        const fd2 = fs.openSync(outFile, 'r');
        try {
          fs.readSync(fd2, buf, 0, len, offset);
        } finally {
          fs.closeSync(fd2);
        }
        offset = size;
        const text = buf.toString('utf8');
        tail = (tail + text).slice(-200000);
        if (onChunk) onChunk(text);
      } catch {}
    };
    const timer = setInterval(flush, 120);
    let timedOut = false;
    const killTimer = timeout > 0 ? setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeout) : null;

    let finished = false;
    const done = (code, signal) => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      if (killTimer) clearTimeout(killTimer);
      flush();
      resolve({ code, signal, output: tail, file: outFile, timedOut });
    };
    child.on('error', (err) => {
      const msg = `\n[spawn error] ${err.message}\n`;
      if (onChunk) { try { onChunk(msg); } catch {} }
      tail += msg;
      done(-1, null);
    });
    child.on('close', (code, signal) => done(code, signal));
  });
}

/** Run and return trimmed stdout only. */
async function capture(exe, args, options = {}) {
  const res = await run(exe, args, options);
  return res.output;
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-pid, 'SIGKILL');
      return;
    }
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    killer.on('error', () => {
      try { process.kill(pid); } catch {}
    });
  } catch {
    try { process.kill(pid); } catch {}
  }
}

module.exports = { run, capture, killTree, tmpRoot, tmpFile, openOutFile, commandFor };
