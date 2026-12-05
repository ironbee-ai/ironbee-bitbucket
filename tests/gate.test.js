'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { gateDecision } = require('../scripts/gate.js');

// The bug this file exists for, from a real run: the verification command
// exited 0 without creating a job, the report said "the verification did not
// produce a job", and the gate was green — because the platform branch exited
// the command's status and never looked at a verdict.

test('gate: a clean exit with no verdict fails, because nothing was verified', () => {
  const decision = gateDecision({ mode: 'platform', platformExitCode: '0', platformVerdict: '' });

  assert.equal(decision.ok, false);
  assert.match(decision.message, /produced no passing verdict/);
  assert.match(decision.message, /nothing was verified/);
});

test('gate: a clean exit with an unknown verdict fails the same way', () => {
  const decision = gateDecision({ mode: 'platform', platformExitCode: '0', platformVerdict: 'unknown' });

  assert.equal(decision.ok, false);
  assert.match(decision.message, /\(unknown\)/);
});

test('gate: a passing verdict on a clean exit is the only green platform path', () => {
  assert.deepEqual(
    gateDecision({ mode: 'platform', platformExitCode: '0', platformVerdict: 'pass' }),
    { ok: true, message: null },
  );
});

// The run looked and found nothing its harness could verify. That is an answer,
// unlike `unknown`, and it must not block a merge.
test('gate: not_applicable is an answer, and passes', () => {
  assert.equal(gateDecision({ mode: 'platform', platformExitCode: '0', platformVerdict: 'not_applicable' }).ok, true);
  assert.equal(gateDecision({ mode: 'local', localVerdict: 'not_applicable' }).ok, true);
});

test('gate: a failing verdict fails even though the command exited cleanly', () => {
  const decision = gateDecision({ mode: 'platform', platformExitCode: '0', platformVerdict: 'fail' });

  assert.equal(decision.ok, false);
});

test('gate: a non-zero exit fails on its own, and says the status', () => {
  const decision = gateDecision({ mode: 'platform', platformExitCode: '2', platformVerdict: 'pass' });

  assert.equal(decision.ok, false);
  assert.match(decision.message, /exit 2/);
});

// Absent rather than zero: the step that records the status never ran at all.
test('gate: a missing exit status means the verification never ran', () => {
  const decision = gateDecision({ mode: 'platform', platformExitCode: '', platformVerdict: 'pass' });

  assert.equal(decision.ok, false);
  assert.match(decision.message, /did not run/);
});

test('gate: local mode passes only on a verdict, never on silence', () => {
  assert.equal(gateDecision({ mode: 'local', localVerdict: 'pass' }).ok, true);
  assert.equal(gateDecision({ mode: 'local', localVerdict: 'fail' }).ok, false);
  assert.equal(gateDecision({ mode: 'local', localVerdict: 'unknown' }).ok, false);

  const silent = gateDecision({ mode: 'local', localVerdict: '' });
  assert.equal(silent.ok, false);
  assert.match(silent.message, /verdict: none/);
});

// ─── A run that verified nothing ─────────────────────────────────────────────
//
// The CLI exits 1 for `not_applicable` on purpose, so that a caller reading the
// exit status alone never takes it for a pass. The gate reads the verdict too:
// that one exit with that one verdict passes, and says it verified nothing.

const { NOT_APPLICABLE_NOTICE } = require('../scripts/gate.js');
const annotations = require('../scripts/annotations.js');

test('gate: exit 1 with a not_applicable verdict passes, with the notice', () => {
  assert.deepEqual(
    gateDecision({ mode: 'platform', platformExitCode: '1', platformVerdict: 'not_applicable' }),
    { ok: true, message: null, notice: NOT_APPLICABLE_NOTICE },
  );
  assert.match(NOT_APPLICABLE_NOTICE, /^IronBee verified nothing in this run/);
  assert.match(NOT_APPLICABLE_NOTICE, /report/);
});

test('gate: exit 1 with any other verdict, or none, still fails', () => {
  for (const platformVerdict of ['fail', 'unknown', '', undefined, 'pass']) {
    const decision = gateDecision({ mode: 'platform', platformExitCode: '1', platformVerdict });
    assert.equal(decision.ok, false, String(platformVerdict));
    assert.match(decision.message, /exit 1/, String(platformVerdict));
    assert.equal(decision.notice, undefined, String(platformVerdict));
  }
});

// Only exit 1 means "succeeded, but not a pass": cancelled (2), unfinished (3)
// and anything else stay failures whatever verdict was read.
test('gate: any other non-zero exit with not_applicable still fails', () => {
  for (const code of ['2', '3', '4', '137']) {
    const decision = gateDecision({ mode: 'platform', platformExitCode: code, platformVerdict: 'not_applicable' });
    assert.equal(decision.ok, false, code);
    assert.match(decision.message, new RegExp(`exit ${code}`), code);
  }
});

test('gate: exit 0 cases are as they were, and a not_applicable pass is never silent', () => {
  assert.deepEqual(gateDecision({ mode: 'platform', platformExitCode: '0', platformVerdict: 'pass' }), { ok: true, message: null });
  assert.equal(gateDecision({ mode: 'platform', platformExitCode: '0', platformVerdict: 'fail' }).ok, false);
  assert.match(gateDecision({ mode: 'platform', platformExitCode: '0', platformVerdict: '' }).message, /nothing was verified/);
  assert.deepEqual(
    gateDecision({ mode: 'platform', platformExitCode: '0', platformVerdict: 'not_applicable' }),
    { ok: true, message: null, notice: NOT_APPLICABLE_NOTICE },
  );
});

test('gate: the local engine is as it was', () => {
  assert.deepEqual(gateDecision({ mode: 'local', localVerdict: 'not_applicable' }), { ok: true, message: null });
});

/** The gate step as it runs. */
function runGate(env) {
  return require('node:child_process').spawnSync('node', [require('node:path').join(__dirname, '..', 'scripts', 'gate.js')], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, MODE: 'platform', ...env },
  });
}

test('step: a not_applicable pass prints the notice and exits 0, a fail the error and 1', () => {
  const passed = runGate({ PLATFORM_CODE: '1', PLATFORM_VERDICT: 'not_applicable' });
  assert.equal(passed.status, 0);
  assert.equal(passed.stdout, `${annotations.format('notice', NOT_APPLICABLE_NOTICE)}\n`);
  assert.match(passed.stdout, /NOTICE:/);

  const failed = runGate({ PLATFORM_CODE: '1', PLATFORM_VERDICT: 'fail' });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, `${annotations.format('error', 'verification did not pass (exit 1)')}\n`);

  assert.equal(runGate({ PLATFORM_CODE: '0', PLATFORM_VERDICT: 'pass' }).stdout, '');
});

// ─── not_applicable after a fix ──────────────────────────────────────────────
//
// The verification after a fix is what shows the fix works. When it verified
// nothing the fix is unverified, so the run fails on either engine: a
// not_applicable passes only in a run that applied no fix.

const { UNVERIFIED_FIX_MESSAGE } = require('../scripts/gate.js');

test('gate: not_applicable after a fix fails, on the platform at any exit', () => {
  for (const platformExitCode of ['1', '0']) {
    assert.deepEqual(
      gateDecision({ mode: 'platform', platformExitCode, platformVerdict: 'not_applicable', fixApplied: 'true' }),
      { ok: false, message: UNVERIFIED_FIX_MESSAGE },
      platformExitCode,
    );
  }
  assert.match(UNVERIFIED_FIX_MESSAGE, /the fix is unverified/);
});

test('gate: not_applicable after a fix fails on the local engine too', () => {
  assert.deepEqual(gateDecision({ mode: 'local', localVerdict: 'not_applicable', fixApplied: 'true' }), { ok: false, message: UNVERIFIED_FIX_MESSAGE });
});

test('gate: a first run\'s not_applicable with no fix is green, and a pass after a fix is green', () => {
  for (const fixApplied of ['false', '', undefined]) {
    assert.deepEqual(
      gateDecision({ mode: 'platform', platformExitCode: '1', platformVerdict: 'not_applicable', fixApplied }),
      { ok: true, message: null, notice: NOT_APPLICABLE_NOTICE },
      String(fixApplied),
    );
    assert.deepEqual(gateDecision({ mode: 'local', localVerdict: 'not_applicable', fixApplied }), { ok: true, message: null });
  }
  assert.deepEqual(gateDecision({ mode: 'platform', platformExitCode: '0', platformVerdict: 'pass', fixApplied: 'true' }), { ok: true, message: null });
  assert.deepEqual(gateDecision({ mode: 'local', localVerdict: 'pass', fixApplied: 'true' }), { ok: true, message: null });
  assert.equal(gateDecision({ mode: 'platform', platformExitCode: '1', platformVerdict: 'fail', fixApplied: 'true' }).ok, false);
});

test('gate: the notice points to the report and promises nothing more', () => {
  assert.equal(
    NOT_APPLICABLE_NOTICE,
    'IronBee verified nothing in this run: the verdict is not_applicable, so the job passes. See the report in the step log.',
  );
});

test('step: not_applicable after a fix prints the error and exits 1', () => {
  const failed = runGate({ PLATFORM_CODE: '1', PLATFORM_VERDICT: 'not_applicable', FIX_APPLIED: 'true' });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, `${annotations.format('error', UNVERIFIED_FIX_MESSAGE)}\n`);
  const passed = runGate({ PLATFORM_CODE: '1', PLATFORM_VERDICT: 'not_applicable', FIX_APPLIED: 'false' });
  assert.equal(passed.status, 0);
});
