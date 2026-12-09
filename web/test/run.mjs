// Runs every test/*.test.mjs and prints the totals. Same file in node and deno:
//   node web/test/run.mjs        (from the repo root)
//   node test/run.mjs            (from web/)
//   deno run -A test/run.mjs
//   add -v to list every check and every file loaded.
// Prints, in this order:
//   FAIL / SKIP lines                     one per failed check and per skipped one (and `ok` lines with -v)
//   FILES n                               test files loaded (a stray script in test/, or a *.test.* file nested
//                                         below it, is a failure: it would otherwise silently not run)
//   CHECKS k                              checks run
//   SKIP n                                checks that could not run here (never counted as passed): the one that
//                                         needs python3 skips without it, and under deno
//   ERRORS e                              test files that threw (each also counted as a failed check)
//   RESULT f failed of N (...)            EVERY failure is in f: failed checks (file errors included), stray files,
//                                         late checks and crashes (an exception or a promise rejection no test
//                                         caught, at any time); N = checks run + those other failures. The
//                                         breakdown follows in brackets. SKIPs are not in N. Printed when the
//                                         process exits, so a late check (a timer in a test) is counted too.
// Exit 1 when f > 0 or the process was already exiting non-zero, else 0. "RESULT 0 failed" therefore means
// nothing failed of any kind.

import {readdirSync, existsSync, statSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import process from 'node:process';
import {makeT} from './check.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const verbose = process.argv.includes('-v');
const ALLOWED = new Set(['run.mjs', 'check.mjs']);   // plus any *.helper.mjs

function findPython() {
  for (const p of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']) {
    if (!existsSync(p)) continue;
    try { execFileSync(p, ['-c', 'pass'], {stdio: 'ignore'}); return p; } catch { /* next */ }
  }
  return null;
}

function strays() {
  const bad = [];
  for (const f of readdirSync(here)) {
    const p = join(here, f);
    if (statSync(p).isDirectory()) {
      const walk = d => { for (const g of readdirSync(d)) { const q = join(d, g);
        if (statSync(q).isDirectory()) walk(q); else if (/\.test\.[cm]?[jt]s$/.test(g)) bad.push(q.slice(here.length + 1)); } };
      walk(p);
    } else if (/\.[cm]?[jt]s$/.test(f) && !f.endsWith('.test.mjs') && !f.endsWith('.helper.mjs') && !ALLOWED.has(f)) bad.push(f);
  }
  return bad.sort();
}

// deno runs no Python-dependent check: it SKIPs there.
const python = globalThis.Deno ? null : findPython();
const files = readdirSync(here).filter(f => f.endsWith('.test.mjs')).sort();
const results = [];
const state = {sealed: false, late: 0, crash: 0};
// A crash (a throw from a test's leftover timer, an un-awaited rejected promise) is caught here, printed, and
// counted in RESULT. Registered before any test file loads, so a crash at any time is counted.
function crashed(kind, e) {
  state.crash++;
  process.exitCode = 1;   // set now: if the exit handler below never runs (a crash before it, a throwing exit listener), the run still exits 1
  console.log(`FAIL crash (${kind}): ${String(e?.stack ?? e)}`);
}
process.on('uncaughtException', e => crashed('uncaught exception', e));
process.on('unhandledRejection', e => crashed('unhandled rejection', e));
for (const f of files) {
  if (verbose) console.log(`file ${f}`);
  try {
    const mod = await import(pathToFileURL(join(here, f)).href);
    if (typeof mod.default !== 'function') throw new Error('no default export function');
    await mod.default(makeT(f, results, python, state));
  } catch (e) {
    results.push({file: f, name: 'file threw', ok: false, detail: String(e?.stack ?? e), skip: false,
      kind: 'error'});
  }
}
state.sealed = true;                                               // a check after this line is a late check

const run = results.filter(r => !r.skip);
const skips = results.filter(r => r.skip);
const failed = run.filter(r => !r.ok);
const errors = run.filter(r => r.kind === 'error');

for (const r of results) {
  if (r.skip) console.log(`SKIP ${r.file}: ${r.name} (${r.detail})`);
  else if (!r.ok) console.log(`FAIL ${r.file}: ${r.name}${r.detail ? ' - ' + r.detail : ''}`);
  else if (verbose) console.log(`ok   ${r.file}: ${r.name}`);
}

const stray = strays();
for (const s of stray) console.log(`FAIL stray test file not run by run.mjs: test/${s}`);
console.log(`FILES ${files.length}`);

console.log(`CHECKS ${run.filter(r => r.kind === 'check').length}`);
console.log(`SKIP ${skips.length}`);
console.log(`ERRORS ${errors.length}`);
// RESULT is printed at exit, after any timer a test left behind has fired, so a late check is counted.
process.on('exit', code => {
  const other = stray.length + state.late + state.crash;
  const f = failed.length + other;
  const n = run.length + other;
  console.log(`RESULT ${f} failed of ${n} (checks ${failed.length} of ${run.length}, ` +
    `STRAY ${stray.length}, LATE ${state.late}, CRASH ${state.crash})`);
  process.exitCode = (f || code) ? 1 : 0;                            // never lower a non-zero exit code
});
