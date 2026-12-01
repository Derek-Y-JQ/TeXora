#!/usr/bin/env node
'use strict';
/**
 * TeXora Opaque-Box E2E Test Runner (`tests/e2e/run-e2e.cjs`).
 *
 * Discovers and executes test suites under:
 *   tests/e2e/tier1/*.cjs
 *   tests/e2e/tier2/*.cjs
 *   tests/e2e/tier3/*.cjs
 *   tests/e2e/tier4/*.cjs
 *
 * Module export contract:
 *   module.exports = {
 *     tier: 1 | 2 | 3 | 4,
 *     suite: 'suite-name',
 *     tests: [
 *       { id, feature, features?, name, timeoutMs?, run: async () => void }
 *     ]
 *   };
 *
 * CLI flags:
 *   --tier=1|2|3|4|all   (default: all; comma-separated values like --tier=1,2 also supported)
 *   --feature=F2.7       (filter by feature ID)
 *   --filter=<substr>    (case-insensitive substring match on id, name, suite, feature)
 *   --json               (emit machine-readable JSON report to stdout)
 *   --verbose            (print individual test results & full failure stacks)
 *   --timeout=<ms>       (default per-test timeout in ms; default 30000)
 *   --help / -h          (show usage and exit 0)
 */
const fs = require('node:fs');
const path = require('node:path');
const { cleanupActiveResources } = require('./harness/workspace');

const E2E_ROOT = __dirname;
const TIER_NUMBERS = [1, 2, 3, 4];

function printHelp() {
  console.log([
    'Usage: node tests/e2e/run-e2e.cjs [options]',
    '',
    'Options:',
    '  --tier=1|2|3|4|all   Select tier(s) to run (default: all; comma-separated ok)',
    '  --feature=<ID>       Filter tests by feature ID (e.g. --feature=F2.7)',
    '  --filter=<substr>    Substring filter on test id, name, suite, or feature',
    '  --timeout=<ms>       Per-test timeout in milliseconds (default: 30000)',
    '  --json               Output structured JSON report to stdout',
    '  --verbose            Show per-test status lines and full error stacks',
    '  --help, -h           Show this help message'
  ].join('\n'));
}

function parseCliArgs(argv) {
  const opts = {
    tiers: [...TIER_NUMBERS],
    feature: '',
    filter: '',
    json: false,
    verbose: false,
    timeoutMs: 30000,
    timeoutExplicit: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--verbose' || a === '-v') {
      opts.verbose = true;
    } else if (a.startsWith('--tier=')) {
      const rawVal = a.slice('--tier='.length);
      const val = rawVal.trim().toLowerCase();
      if (val === 'all') {
        opts.tiers = [...TIER_NUMBERS];
      } else {
        if (!val) {
          throw new Error(`Invalid --tier value: "${rawVal}" (expected 1|2|3|4|all)`);
        }
        const tokens = val.split(',');
        const parsed = [];
        for (const rawTok of tokens) {
          const tok = rawTok.trim();
          if (!/^[1-4]$/.test(tok)) {
            throw new Error(`Invalid --tier value: "${rawVal}" (invalid token "${rawTok}"; expected 1|2|3|4|all)`);
          }
          parsed.push(Number(tok));
        }
        opts.tiers = Array.from(new Set(parsed)).sort((x, y) => x - y);
      }
    } else if (a.startsWith('--feature=')) {
      opts.feature = a.slice('--feature='.length).trim();
    } else if (a.startsWith('--filter=')) {
      opts.filter = a.slice('--filter='.length).trim();
    } else if (a.startsWith('--timeout=')) {
      const raw = a.slice('--timeout='.length).trim();
      const n = Number(raw);
      if (!raw || !Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid --timeout value: "${a}"`);
      }
      opts.timeoutMs = n;
      opts.timeoutExplicit = true;
    } else {
      throw new Error(`Unknown CLI argument: "${a}" (use --help for usage)`);
    }
  }
  return opts;
}

function normalizeFeatures(test) {
  const set = new Set();
  if (test.feature) set.add(String(test.feature));
  if (Array.isArray(test.features)) {
    for (const f of test.features) {
      if (f) set.add(String(f));
    }
  }
  return Array.from(set);
}

function discoverSuites(tiers) {
  const discovered = [];
  const loadErrors = [];

  for (const tier of tiers) {
    const dir = path.join(E2E_ROOT, `tier${tier}`);
    if (!fs.existsSync(dir)) continue;
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.cjs'))
      .sort();

    for (const file of files) {
      const fullPath = path.join(dir, file);
      const relPath = path.relative(E2E_ROOT, fullPath);
      try {
        const mod = require(fullPath);
        let suiteName = path.basename(file, '.cjs');
        let suiteTier = tier;
        let tests = [];

        if (typeof mod === 'function') {
          const collected = [];
          mod((t) => collected.push(t));
          tests = collected;
        } else if (Array.isArray(mod)) {
          tests = mod;
        } else if (mod && Array.isArray(mod.tests)) {
          suiteName = mod.suite || suiteName;
          suiteTier = mod.tier || tier;
          tests = mod.tests;
        } else {
          throw new Error(`Suite ${relPath} must export { tier, suite, tests: [...] }`);
        }

        for (let idx = 0; idx < tests.length; idx++) {
          const t = tests[idx];
          if (!t || typeof t.run !== 'function') {
            throw new Error(`Invalid test entry at index ${idx} in ${relPath}: missing run() function`);
          }
          const features = normalizeFeatures(t);
          discovered.push({
            tier: t.tier || suiteTier,
            suite: suiteName,
            file: relPath,
            id: t.id || `${suiteName}#${idx + 1}`,
            feature: t.feature || features[0] || 'unassigned',
            features,
            name: t.name || t.id || `test #${idx + 1}`,
            timeoutMs: t.timeoutMs || 0,
            run: t.run
          });
        }
      } catch (err) {
        loadErrors.push({
          tier,
          suite: path.basename(file, '.cjs'),
          file: relPath,
          id: `LOAD_ERROR:${relPath}`,
          feature: 'harness',
          features: ['harness'],
          name: `Failed to load suite ${relPath}`,
          error: err
        });
      }
    }
  }

  return { discovered, loadErrors };
}

function matchesFilters(test, opts) {
  if (opts.feature) {
    const target = opts.feature.toLowerCase();
    const feats = test.features.map((f) => f.toLowerCase());
    if (test.feature.toLowerCase() !== target && !feats.includes(target)) {
      return false;
    }
  }
  if (opts.filter) {
    const needle = opts.filter.toLowerCase();
    const hay = [test.id, test.name, test.suite, test.feature, ...test.features]
      .join(' ')
      .toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

function snapshotEnv() {
  return { ...process.env };
}

function restoreEnvSnapshot(snap) {
  for (const k of Object.keys(process.env)) {
    if (!Object.prototype.hasOwnProperty.call(snap, k)) {
      delete process.env[k];
    }
  }
  for (const [k, v] of Object.entries(snap)) {
    if (process.env[k] !== v) {
      process.env[k] = v;
    }
  }
}

async function runSingleTest(test, defaultTimeoutMs, timeoutExplicit = false) {
  const timeoutMs = timeoutExplicit
    ? defaultTimeoutMs
    : (test.timeoutMs > 0 ? test.timeoutMs : defaultTimeoutMs);
  const started = Date.now();
  const envSnap = snapshotEnv();
  let timer = null;
  let timedOut = false;
  let rogueRejection = null;

  const onUnhandled = (reason) => {
    if (!timedOut && !rogueRejection) {
      rogueRejection = reason instanceof Error ? reason : new Error(`Unhandled rejection: ${String(reason)}`);
    }
  };
  process.on('unhandledRejection', onUnhandled);

  const testPromise = Promise.resolve().then(() => test.run());

  try {
    await Promise.race([
      testPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`Test timed out after ${timeoutMs}ms (${test.id})`));
        }, timeoutMs);
      })
    ]);
    // Give microtasks a single tick to surface any stray rejections
    await new Promise((resolve) => setImmediate(resolve));
    if (rogueRejection) throw rogueRejection;
    return {
      ...pickMeta(test),
      status: 'pass',
      durationMs: Date.now() - started
    };
  } catch (err) {
    if (timedOut) {
      // Suppress late rejection from the abandoned test promise after cleanup
      testPromise.catch(() => {});
    }
    return {
      ...pickMeta(test),
      status: 'fail',
      durationMs: Date.now() - started,
      errorCode: err && err.code ? String(err.code) : undefined,
      errorMessage: err && err.message ? err.message : String(err),
      errorStack: err && err.stack ? err.stack : String(err)
    };
  } finally {
    if (timer) clearTimeout(timer);
    process.removeListener('unhandledRejection', onUnhandled);
    if (timedOut) {
      testPromise.catch(() => {});
    }
    await cleanupActiveResources({ isTimeout: timedOut });
    restoreEnvSnapshot(envSnap);
  }
}

function pickMeta(test) {
  return {
    id: test.id,
    tier: test.tier,
    suite: test.suite,
    file: test.file,
    feature: test.feature,
    features: test.features,
    name: test.name
  };
}

function buildSummary(results, totalDurationMs) {
  const byTier = {};
  const byFeature = {};
  let passed = 0;
  let failed = 0;

  for (const r of results) {
    if (r.status === 'pass') passed++;
    else failed++;

    const tk = `tier${r.tier}`;
    if (!byTier[tk]) byTier[tk] = { tier: r.tier, total: 0, passed: 0, failed: 0 };
    byTier[tk].total++;
    if (r.status === 'pass') byTier[tk].passed++;
    else byTier[tk].failed++;

    const feats = r.features && r.features.length > 0 ? r.features : [r.feature || 'unassigned'];
    for (const f of feats) {
      if (!byFeature[f]) byFeature[f] = { feature: f, total: 0, passed: 0, failed: 0 };
      byFeature[f].total++;
      if (r.status === 'pass') byFeature[f].passed++;
      else byFeature[f].failed++;
    }
  }

  return {
    total: results.length,
    passed,
    failed,
    durationMs: totalDurationMs,
    byTier,
    byFeature,
    failures: results.filter((r) => r.status === 'fail'),
    results
  };
}

function printHumanReport(summary, opts) {
  console.log('');
  console.log('=== TeXora E2E Summary by Tier ===');
  const tierKeys = Object.keys(summary.byTier).sort();
  if (tierKeys.length === 0) {
    console.log('  (no tests executed)');
  } else {
    for (const k of tierKeys) {
      const row = summary.byTier[k];
      console.log(`  Tier ${row.tier}: ${row.passed}/${row.total} passed, ${row.failed} failed`);
    }
  }

  const featureKeys = Object.keys(summary.byFeature).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (featureKeys.length > 0) {
    console.log('');
    console.log('=== TeXora E2E Summary by Feature ===');
    for (const f of featureKeys) {
      const row = summary.byFeature[f];
      const mark = row.failed === 0 ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] ${f.padEnd(8)} ${row.passed}/${row.total} passed`);
    }
  }

  if (summary.failures.length > 0) {
    console.log('');
    console.log(`=== Failures (${summary.failures.length}) ===`);
    for (const f of summary.failures) {
      const codeTag = f.errorCode ? ` [${f.errorCode}]` : '';
      console.log(`  FAIL ${f.id} (Tier ${f.tier}, ${f.feature}) — ${f.name}`);
      console.log(`       ${f.errorMessage}${codeTag}`);
      if (opts.verbose && f.errorStack) {
        const indented = f.errorStack
          .split('\n')
          .map((l) => `       ${l}`)
          .join('\n');
        console.log(indented);
      }
    }
  }

  console.log('');
  console.log(
    `TOTAL: ${summary.passed}/${summary.total} passed, ${summary.failed} failed (${summary.durationMs}ms)`
  );
}

function writeAndFlush(stream, data) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || !stream.writable) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      stream.removeListener('error', finish);
      stream.removeListener('close', finish);
      resolve();
    };
    stream.once('error', finish);
    stream.once('close', finish);
    try {
      const payload = data === undefined || data === null ? '' : data;
      if (typeof payload === 'string') {
        stream.write(payload, 'utf8', finish);
      } else {
        stream.write(payload, finish);
      }
    } catch (_) {
      finish();
    }
  });
}

async function flushAndExit(code) {
  await Promise.all([
    writeAndFlush(process.stdout, ''),
    writeAndFlush(process.stderr, '')
  ]);
  process.exit(code);
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[run-e2e] ${err.message}`);
    await flushAndExit(1);
    return;
  }

  if (opts.help) {
    printHelp();
    await flushAndExit(0);
    return;
  }

  const startedAll = Date.now();
  const { discovered, loadErrors } = discoverSuites(opts.tiers);
  const selected = discovered.filter((t) => matchesFilters(t, opts));

  const results = [];

  for (const le of loadErrors) {
    results.push({
      ...pickMeta(le),
      status: 'fail',
      durationMs: 0,
      errorCode: le.error && le.error.code ? String(le.error.code) : 'SUITE_LOAD_ERROR',
      errorMessage: le.error && le.error.message ? le.error.message : String(le.error),
      errorStack: le.error && le.error.stack ? le.error.stack : String(le.error)
    });
  }

  for (const test of selected) {
    const res = await runSingleTest(test, opts.timeoutMs, opts.timeoutExplicit);
    results.push(res);
    if (!opts.json && opts.verbose) {
      const tag = res.status === 'pass' ? 'PASS' : 'FAIL';
      console.log(`[${tag}] ${res.id} (${res.durationMs}ms) — ${res.name}`);
    }
  }

  const summary = buildSummary(results, Date.now() - startedAll);

  if (opts.json) {
    await writeAndFlush(process.stdout, JSON.stringify(summary, null, 2) + '\n');
  } else {
    printHumanReport(summary, opts);
    if (summary.total === 0) {
      console.error('[run-e2e] No E2E tests found or matched the requested filters.');
    }
  }

  const exitCode = summary.failed === 0 && summary.total > 0 ? 0 : 1;
  await flushAndExit(exitCode);
}

main().catch(async (err) => {
  console.error('[run-e2e fatal]', err && err.stack || err);
  await flushAndExit(1);
});
