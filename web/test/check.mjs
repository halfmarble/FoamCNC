// Test harness shared by every *.test.mjs file. Pure ES module: runs in node and deno.
//
// A test file exports `default async function (t)`; t has:
//   t.check(name, ok, {detail})  one result. `name` must be a string and `ok` a real boolean: a truthy non-boolean
//                                (a distance, a string, an array) or an un-awaited promise is recorded as a FAIL,
//                                never a pass.
//   t.skip(name, why)            a check that could not run here (e.g. no python3). Counted apart, never as passed.
//   t.python                     the python3 path, or null when none is found or the runtime is deno (set by
//                                run.mjs): a check that needs python3 SKIPs when it is null.
// Every check must run before the file's default function settles. Once every file has run, run.mjs seals the
// harness: a later check() or skip() prints `FAIL ... late check`, is counted in RESULT (printed when the process
// exits, so a late check from a timer is still counted) and sets the exit status to 1.
// A helper module a test file imports is named test/<name>.helper.mjs.

import process from 'node:process';

export function makeT(file, results, python, state) {
  function late(name) {
    console.log(`FAIL ${file}: late check after its file had finished: ${String(name)}`);
    state.late++;
    process.exitCode = 1;
  }
  return {
    python,
    check(name, ok, opts = {}) {
      if (state.sealed) { late(name); return false; }
      if (typeof name !== 'string' || typeof ok !== 'boolean') {
        results.push({file, name: String(name), ok: false, skip: false, kind: 'check',
          detail: `bad check call: name is ${typeof name}, ok is ${typeof ok} (want string, boolean)`});
        return false;
      }
      results.push({file, name, ok, detail: opts.detail ?? '', skip: false, kind: 'check'});
      return ok;
    },
    skip(name, why, opts = {}) {
      if (state.sealed) { late(name); return; }
      results.push({file, name: String(name), ok: false, detail: String(why), skip: true,
        kind: 'skip'});
    },
  };
}
