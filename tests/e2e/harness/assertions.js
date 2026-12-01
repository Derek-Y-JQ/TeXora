'use strict';
/**
 * Domain Assertions & Trace Helpers for TeXora E2E Tests
 * (`tests/e2e/harness/assertions.js`).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Assert that `pdfPath` exists, has size > 64 bytes, begins with `%PDF-`,
 * and contains an `%%EOF` marker.
 */
function assertValidPdf(pdfPath, label = 'PDF') {
  assert.ok(
    typeof pdfPath === 'string' && pdfPath.length > 0,
    `${label}: expected non-empty PDF path, got ${JSON.stringify(pdfPath)}`
  );
  assert.ok(fs.existsSync(pdfPath), `${label}: PDF file does not exist at ${pdfPath}`);
  const stat = fs.statSync(pdfPath);
  assert.ok(stat.size > 64, `${label}: PDF size (${stat.size} bytes) must be > 64 bytes at ${pdfPath}`);
  const buf = fs.readFileSync(pdfPath);
  const head = buf.subarray(0, 8).toString('ascii');
  assert.ok(
    head.startsWith('%PDF-'),
    `${label}: expected %PDF- header, got ${JSON.stringify(head)} at ${pdfPath}`
  );
  const tailStart = Math.max(0, buf.length - 1024);
  const tail = buf.subarray(tailStart).toString('latin1');
  assert.ok(
    tail.includes('%%EOF'),
    `${label}: expected %%EOF marker near end of ${pdfPath}`
  );
}

/**
 * Assert that `dviPath` exists and starts with valid DVI preamble magic `0xF7 0x02`.
 */
function assertValidDvi(dviPath, label = 'DVI') {
  assert.ok(
    typeof dviPath === 'string' && dviPath.length > 0,
    `${label}: expected non-empty DVI path, got ${JSON.stringify(dviPath)}`
  );
  assert.ok(fs.existsSync(dviPath), `${label}: DVI file does not exist at ${dviPath}`);
  const stat = fs.statSync(dviPath);
  assert.ok(stat.size >= 16, `${label}: DVI file too small (${stat.size} bytes) at ${dviPath}`);
  const buf = fs.readFileSync(dviPath);
  assert.equal(buf[0], 0xf7, `${label}: DVI byte 0 must be 0xF7, got 0x${buf[0].toString(16)}`);
  assert.equal(buf[1], 0x02, `${label}: DVI byte 1 must be 0x02, got 0x${buf[1].toString(16)}`);
}

/**
 * Assert that `psPath` exists and starts with `%!PS-Adobe-`.
 */
function assertValidPs(psPath, label = 'PostScript') {
  assert.ok(typeof psPath === 'string' && psPath.length > 0, `${label}: expected non-empty PS path`);
  assert.ok(fs.existsSync(psPath), `${label}: PS file does not exist at ${psPath}`);
  const head = fs.readFileSync(psPath, 'utf8').slice(0, 32);
  assert.ok(head.startsWith('%!PS-Adobe-'), `${label}: expected %!PS-Adobe- header, got ${JSON.stringify(head)}`);
}

/**
 * Filter JSONL trace entries by tool name (exact string or RegExp).
 */
function findInvocations(trace, toolName) {
  if (!Array.isArray(trace)) return [];
  if (toolName instanceof RegExp) {
    return trace.filter((e) => e && toolName.test(String(e.tool || '')));
  }
  return trace.filter((e) => e && e.tool === toolName);
}

/**
 * Assert that `flagOrPrefix` appears in `traceEntry.argv` strictly BEFORE `docArg`
 * AND that `traceEntry.extraArgsAfterDoc` is empty (proving no trailing options leaked
 * after the document argument).
 *
 * @param {object} traceEntry
 * @param {string | RegExp} flagOrPrefix
 * @param {string} [label]
 */
function assertArgBeforeDoc(traceEntry, flagOrPrefix, label = 'arg order') {
  assert.ok(traceEntry && Array.isArray(traceEntry.argv), `${label}: invalid trace entry`);
  assert.ok(
    typeof traceEntry.docArg === 'string' && traceEntry.docArg.length > 0,
    `${label}: trace entry has no docArg (argv=${JSON.stringify(traceEntry.argv)})`
  );
  const docIdx = traceEntry.argv.indexOf(traceEntry.docArg);
  assert.ok(
    docIdx >= 0,
    `${label}: docArg ${JSON.stringify(traceEntry.docArg)} not found in argv=${JSON.stringify(traceEntry.argv)}`
  );

  const matchArg = (arg) => {
    if (flagOrPrefix instanceof RegExp) return flagOrPrefix.test(arg);
    const s = String(flagOrPrefix);
    if (s.endsWith('=')) return arg.startsWith(s);
    return arg === s;
  };

  const flagIdx = traceEntry.argv.findIndex(matchArg);
  assert.ok(
    flagIdx >= 0,
    `${label}: flag ${String(flagOrPrefix)} not found in argv=${JSON.stringify(traceEntry.argv)}`
  );
  assert.ok(
    flagIdx < docIdx,
    `${label}: flag ${String(flagOrPrefix)} (index ${flagIdx}) must precede docArg ${JSON.stringify(traceEntry.docArg)} (index ${docIdx}); argv=${JSON.stringify(traceEntry.argv)}`
  );
  assert.deepEqual(
    traceEntry.extraArgsAfterDoc || [],
    [],
    `${label}: expected zero extraArgsAfterDoc, got ${JSON.stringify(traceEntry.extraArgsAfterDoc)}`
  );
}

/**
 * Verify that zero temp console log files (`compile-console*.log`, `texora-console*.log`,
 * etc.) were leaked anywhere under `dir`.
 */
function assertNoTempConsoleLogs(dir, label = 'temp console log hygiene') {
  if (!dir || !fs.existsSync(dir)) return;
  const leaked = [];
  const tempLogRe = /^(?:compile-console|texora-console|cmd-\d+).*\.log$/i;

  function walk(cur) {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (tempLogRe.test(ent.name) || /compile-console/i.test(ent.name)) {
        leaked.push(full);
      }
    }
  }

  walk(dir);
  assert.deepEqual(
    leaked,
    [],
    `${label}: leaked temp console log file(s) found under ${dir}: ${JSON.stringify(leaked)}`
  );
}

/**
 * Poll `fn()` asynchronously until it returns a truthy value or `timeoutMs` elapses.
 */
async function waitForCondition(fn, { timeoutMs = 5000, intervalMs = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() <= deadline) {
    try {
      const val = await fn();
      if (val) return val;
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const detail = lastErr ? ` (last error: ${lastErr.message})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${detail}`);
}

module.exports = {
  assertValidPdf,
  assertValidDvi,
  assertValidPs,
  findInvocations,
  assertArgBeforeDoc,
  assertNoTempConsoleLogs,
  waitForCondition
};
