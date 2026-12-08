'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

// run.sh is the action's steps as one bash script. Sourcing it defines its
// helpers and stops, so the translation of GitHub's machinery — step outputs,
// `success()`, the event — is tested here; the decisions themselves live in
// the Node scripts and are tested beside them, and the pipe end to end in
// pipe-sh.test.js.

const ROOT = path.join(__dirname, '..');
const RUN_SH = path.join(ROOT, 'scripts', 'run.sh');

function bash(snippet, env) {
  return execFileSync('bash', ['-c', `source "${RUN_SH}"; ${snippet}`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'run-sh-'));
}

// ─── Step outputs ────────────────────────────────────────────────────────────

test('outputs: key=value lines come back as PREFIX_key', () => {
  const dir = tempDir();
  const file = path.join(dir, 'out');
  fs.writeFileSync(file, 'mode=platform\nconsole_url=console.ironbee.dev\nempty=\nwith_equals=a=b\n');
  const printed = bash(`read_outputs PLAN "${file}"; printf '%s|%s|%s|%s' "$PLAN_mode" "$PLAN_console_url" "$PLAN_empty" "$PLAN_with_equals"`);
  assert.equal(printed, 'platform|console.ironbee.dev||a=b');
});

test('outputs: the delimiter form keeps every line, and only those', () => {
  const dir = tempDir();
  const file = path.join(dir, 'out');
  fs.writeFileSync(file, 'before=1\ncli_args<<IRONBEE_EOF\n--project\nmy shop\n\nIRONBEE_EOF\nafter=2\n');
  const printed = bash(`read_outputs PLAN "${file}"; printf '[%s]|%s|%s' "$PLAN_cli_args" "$PLAN_before" "$PLAN_after"`);
  assert.equal(printed, '[--project\nmy shop\n]|1|2');
});

test('outputs: an empty delimited value is empty', () => {
  const dir = tempDir();
  const file = path.join(dir, 'out');
  fs.writeFileSync(file, 'cli_args<<IRONBEE_EOF\n\nIRONBEE_EOF\n');
  assert.equal(bash(`read_outputs PLAN "${file}"; printf '[%s]' "$PLAN_cli_args"`), '[]');
});

// The action's own step writes `ironbee-version`; a hyphen cannot be in a bash
// name, so it reads back with an underscore.
test('outputs: a hyphenated key reads back with an underscore', () => {
  const dir = tempDir();
  const file = path.join(dir, 'out');
  fs.writeFileSync(file, 'ironbee-version=2.1.0\n');
  assert.equal(bash(`read_outputs INSTALL_CLI "${file}"; printf '%s' "$INSTALL_CLI_ironbee_version"`), '2.1.0');
});

// A value is data a step wrote — a prompt, a title — and is never run as shell.
test('outputs: a value is read, never evaluated', () => {
  const dir = tempDir();
  const file = path.join(dir, 'out');
  const marker = path.join(dir, 'ran');
  fs.writeFileSync(file, `title=$(touch ${marker})\nprompt<<D\n\`touch ${marker}\`\nD\nbad key=x\n`);
  const printed = bash(`read_outputs X "${file}"; printf '%s' "$X_title"`);
  assert.equal(printed, `$(touch ${marker})`);
  assert.equal(fs.existsSync(marker), false);
});

test('outputs: a missing file reads as no outputs', () => {
  assert.equal(bash('read_outputs PLAN /nonexistent/file; printf "[%s]" "$PLAN_mode"'), '[]');
});

// ─── Steps ───────────────────────────────────────────────────────────────────

// GitHub's model: a failing step does not end the job; it stops the steps after
// it that are not `always()`, and the job ends red.
test('steps: a failure is recorded, and success() turns false', () => {
  const dir = tempDir();
  const printed = bash(`
    IRONBEE_STATE="${dir}"; STEP_FAILED=''
    ok() { echo "key=value" >> "$IRONBEE_OUTPUT"; }
    broken() { false; echo "never reached"; }
    run_step first "First" ok >/dev/null
    if success; then echo "after first: success"; fi
    run_step second "Second" broken >/dev/null
    if success; then echo "after second: success"; else echo "after second: failed ($STEP_FAILED)"; fi
    printf '%s|%s|%s\\n' "$FIRST_key" "$FIRST_conclusion" "$SECOND_conclusion"
  `);
  assert.match(printed, /after first: success/);
  assert.match(printed, /after second: failed \(Second\)/);
  assert.match(printed, /value\|success\|failure/);
  assert.doesNotMatch(printed, /never reached/);
});

// Each step runs as GitHub runs a `shell: bash` step: `set -eo pipefail`.
test('steps: a step body runs with errexit and pipefail', () => {
  const dir = tempDir();
  const printed = bash(`
    IRONBEE_STATE="${dir}"; STEP_FAILED=''
    piped() { false | true; echo "not reached"; }
    run_step piped "Piped" piped
    printf '[%s]' "$PIPED_conclusion"
  `);
  assert.match(printed, /\[failure\]$/);
  assert.doesNotMatch(printed, /not reached/);
});

test('steps: an `exit 0` ends the step, not the job', () => {
  const dir = tempDir();
  const printed = bash(`
    IRONBEE_STATE="${dir}"; STEP_FAILED=''
    early() { echo "done=yes" >> "$IRONBEE_OUTPUT"; exit 0; }
    run_step early "Early" early >/dev/null
    echo "still running: $EARLY_done $EARLY_conclusion"
  `);
  assert.match(printed, /still running: yes success/);
});

test('steps: each step is a header under its own name', () => {
  const dir = tempDir();
  const printed = bash(`IRONBEE_STATE="${dir}"; STEP_FAILED=''; noop() { :; }; run_step job-reverified "Read the re-verification job" noop`);
  assert.equal(printed, '\x1b[1m▶ Read the re-verification job\x1b[0m\n');
});

// A pipe's variables reach every process it starts; the action handed each step
// only what its `env:` named.
test('inputs: taken out of the environment, kept in the shell', () => {
  const printed = bash('unexport_inputs; printf "%s|" "$INPUT_BITBUCKET_OAUTH_TOKEN"; bash -c \'printf "%s" "${INPUT_BITBUCKET_OAUTH_TOKEN:-unset}"\'', {
    INPUT_BITBUCKET_OAUTH_TOKEN: 'bb-secret',
  });
  assert.equal(printed, 'bb-secret|unset');
});

// ─── The restart before a re-verification ────────────────────────────────────

// The process the pipe started, from a subshell that exits at once, so it is
// nobody's child here and is gone the moment it is stopped.
const START_OLD = '( sleep 30 >/dev/null 2>&1 & echo $! > .ironbee/app.pid ); OLD="$(cat .ironbee/app.pid)"';
const OLD_STATE = 'if kill -0 "$OLD" 2>/dev/null; then echo old=up; kill "$OLD"; else echo old=stopped; fi';

// What the start command serves is the build's output, so a restart that only
// re-runs the start command serves the pre-fix build.
test('restart: without a restart command the build runs again, then the start command replaces the process', () => {
  const dir = tempDir();
  const printed = bash(`
    cd "${dir}"; mkdir -p .ironbee/artifacts
    ${START_OLD}
    APP_RESTART_COMMAND=''
    APP_BUILD_COMMAND='echo build >> order'
    APP_START_COMMAND='echo start >> order; exec sleep 30'
    restart_app; echo "code=$?"
    for i in 1 2 3 4 5 6 7 8 9 10; do grep -q start order 2>/dev/null && break; sleep 0.2; done
    ${OLD_STATE}
    NEW="$(cat .ironbee/app.pid)"
    if [ "$NEW" != "$OLD" ] && kill -0 "$NEW" 2>/dev/null; then echo new=up; kill "$NEW"; fi
    cat order
  `);
  const lines = printed.split('\n').filter((line) => !line.includes('Rebuilding the application'));
  assert.equal(lines.join('\n'), 'code=0\nold=stopped\nnew=up\nbuild\nstart\n');
});

// Left running, the process the pipe started keeps the port and the old code.
test('restart: a restart command runs once the process the pipe started is stopped, and owns the rebuild', () => {
  const dir = tempDir();
  const printed = bash(`
    cd "${dir}"; mkdir -p .ironbee/artifacts
    ${START_OLD}
    APP_RESTART_COMMAND="if kill -0 $OLD 2>/dev/null; then echo old-still-up >> order; fi; echo restart >> order"
    APP_BUILD_COMMAND='echo build >> order'
    APP_START_COMMAND='echo start >> order'
    restart_app; echo "code=$?"
    ${OLD_STATE}
    cat order
  `);
  assert.equal(printed, 'Restarting the application with APP_RESTART_COMMAND\ncode=0\nold=stopped\nrestart\n');
});

// The start command's children would otherwise outlive the restart, keep the
// port, and serve the pre-fix code to the re-verification.
test('restart: the process group the pipe started stops whole, and the new one leads its own', () => {
  const dir = tempDir();
  const printed = bash(`
    cd "${dir}"; mkdir -p .ironbee/artifacts
    ( set -m; nohup bash -c 'sleep 30 & echo $! > child.pid; wait' < /dev/null > /dev/null 2>&1 & echo $! > .ironbee/app.pid )
    for i in 1 2 3 4 5 6 7 8 9 10; do [ -s child.pid ] && break; sleep 0.2; done
    CHILD="$(cat child.pid)"; [ -n "$CHILD" ] || exit 9
    APP_RESTART_COMMAND=''
    APP_BUILD_COMMAND=''
    APP_START_COMMAND='exec sleep 30'
    restart_app >/dev/null; echo "code=$?"
    sleep 0.5
    if kill -0 "$CHILD" 2>/dev/null; then echo child=up; kill "$CHILD"; else echo child=stopped; fi
    NEW="$(cat .ironbee/app.pid)"
    if [ "$(ps -o pgid= -p "$NEW" | tr -d ' ')" = "$NEW" ]; then echo new=own-group; fi
    stop_app_process "$NEW"
  `);
  assert.equal(printed, 'code=0\nchild=stopped\nnew=own-group\n');
});

test('stop: the application started by command stops whole, what it spawned included', () => {
  const dir = tempDir();
  const printed = bash(`
    cd "${dir}"; mkdir -p .ironbee/artifacts
    APP_START_COMMAND='echo started; sleep 30 & echo $! > child.pid; wait'
    ( set -eo pipefail; start_app_process )
    for i in 1 2 3 4 5 6 7 8 9 10; do [ -s child.pid ] && break; sleep 0.2; done
    APP="$(cat .ironbee/app.pid)"; CHILD="$(cat child.pid)"
    [ -n "$APP" ] && [ -n "$CHILD" ] || exit 9
    if [ "$(ps -o pgid= -p "$APP" | tr -d ' ')" = "$APP" ]; then echo app=own-group; fi
    stop_app_process "$APP"
    sleep 0.5
    if kill -0 "$CHILD" 2>/dev/null; then echo child=up; kill "$CHILD"; else echo child=stopped; fi
    cat .ironbee/artifacts/app.log
  `);
  assert.equal(printed, 'app=own-group\nchild=stopped\nstarted\n');
});

// The application leads its own process group, out of reach of the signal a
// cancelled job sends the job's: the job's trap stops it, then ends the job.
test('signals: a cancelled job stops the application it started, its group whole', () => {
  const dir = tempDir();
  const result = spawnSync('bash', ['-c', `
    source "${RUN_SH}"
    cd "${dir}"; mkdir -p .ironbee/artifacts; IRONBEE_STATE="$PWD/.ironbee"
    APP_START_COMMAND='sleep 30 & echo $! > child.pid; wait'
    start_app_process
    for i in 1 2 3 4 5 6 7 8 9 10; do [ -s child.pid ] && break; sleep 0.2; done
    [ -s child.pid ] || exit 9
    trap_signals
    kill -TERM $$
    echo not-reached
  `], { encoding: 'utf8', env: { PATH: process.env.PATH } });

  assert.equal(result.status, 143, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /not-reached/);
  const alive = (pid) => spawnSync('kill', ['-0', pid]).status === 0;
  const app = fs.readFileSync(path.join(dir, '.ironbee', 'app.pid'), 'utf8').trim();
  const child = fs.readFileSync(path.join(dir, 'child.pid'), 'utf8').trim();
  spawnSync('sleep', ['0.5']);
  assert.equal(alive(app), false);
  assert.equal(alive(child), false);
});

// A process that leads no group is still stopped, and nothing else is touched.
test('stop: a process that leads no group is stopped alone', () => {
  const printed = bash(`
    sleep 30 & PID=$!
    stop_app_process "$PID"; wait "$PID" 2>/dev/null
    if kill -0 "$PID" 2>/dev/null; then echo up; else echo stopped; fi
    echo still-here
  `);
  assert.equal(printed, 'stopped\nstill-here\n');
});

test('restart: a build that fails on the fixed code fails the restart, and starts nothing', () => {
  const dir = tempDir();
  const printed = bash(`
    cd "${dir}"; mkdir -p .ironbee/artifacts
    APP_RESTART_COMMAND=''
    APP_BUILD_COMMAND='exit 3'
    APP_START_COMMAND='echo start >> order'
    restart_app; echo "code=$?"
    sleep 0.5; [ -f order ] || echo nothing-started
  `);
  assert.match(printed, /ERROR:.*APP_BUILD_COMMAND failed on the fixed code/);
  assert.match(printed, /code=1\nnothing-started\n$/);
});

// A restart command takes the port the pipe's application holds, so that
// application stops whole first, what it spawned included.
test('restart: a restart command runs once the process group the pipe started is stopped whole', () => {
  const dir = tempDir();
  const printed = bash(`
    cd "${dir}"; mkdir -p .ironbee/artifacts
    APP_START_COMMAND='sleep 30 & echo $! > child.pid; wait'
    ( set -eo pipefail; start_app_process )
    for i in 1 2 3 4 5 6 7 8 9 10; do [ -s child.pid ] && break; sleep 0.2; done
    CHILD="$(cat child.pid)"; [ -n "$CHILD" ] || exit 9
    APP_RESTART_COMMAND='echo restart >> order'
    restart_app >/dev/null; echo "code=$?"
    if kill -0 "$CHILD" 2>/dev/null; then echo child=up; kill "$CHILD"; else echo child=stopped; fi
    cat order
  `);
  assert.equal(printed, 'code=0\nchild=stopped\nrestart\n');
});

// ─── An application that dies while starting ─────────────────────────────────

const WATCH = require('../scripts/watch-app.js');

test('start: the start command\'s exit status lands where watch-app.js reads it', () => {
  assert.equal(WATCH.EXIT_FILE, '.ironbee/app.exit');
  assert.equal(WATCH.LOG_FILE, '.ironbee/artifacts/app.log');
  for (const [command, status, logged] of [['echo build failed; exit 3', '3', 'build failed'], ['echo handed off', '0', 'handed off']]) {
    const dir = tempDir();
    const printed = bash(`
      cd "${dir}"; mkdir -p .ironbee/artifacts; echo 9 > .ironbee/app.exit
      APP_START_COMMAND='${command}'
      ( set -eo pipefail; start_app_process )
      for i in $(seq 50); do s="$(cat .ironbee/app.exit 2>/dev/null)"; [ -n "$s" ] && [ "$s" != 9 ] && break; sleep 0.1; done
      cat .ironbee/app.exit .ironbee/artifacts/app.log
    `);
    assert.equal(printed, `${status}\n${logged}\n`, command);
  }
});

/** A loopback port nothing listens on. */
function closedPort() {
  return Number(execFileSync(process.execPath, ['-e',
    "const s = require('net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); });",
  ], { encoding: 'utf8' }).trim());
}

/**
 * A stub `ironbee` whose `verify` waits for the application: SIGTERM ends it
 * with 2, and left alone it prints a passing job after `seconds`. It notes a
 * SIGTERM. Anything else is the version.
 */
function waitingIronbee(seconds) {
  const bin = tempDir();
  const notes = path.join(bin, 'notes');
  fs.writeFileSync(path.join(bin, 'ironbee'), [
    '#!/usr/bin/env bash',
    'if [ "$1" != verify ]; then echo 0.0.0; exit 0; fi',
    `trap 'kill "$SLEEPER" 2>/dev/null; echo signalled >> "${notes}"; exit 2' TERM`,
    `sleep ${String(seconds)} > /dev/null 2>&1 &`,
    'SLEEPER=$!',
    'wait "$SLEEPER"',
    'printf \'{"id":"j1","status":"completed","result":{"status":"pass"}}\\n\'',
    '',
  ].join('\n'), { mode: 0o755 });
  return { bin, notes: () => (fs.existsSync(notes) ? fs.readFileSync(notes, 'utf8') : '') };
}

/**
 * The re-verification step alone, its function read out of run.sh (sourcing
 * defines the helpers only), what the first start left an exit status of 1.
 */
function reverify({ restart, start, seconds, env = {} }) {
  const dir = tempDir();
  const cli = waitingIronbee(seconds);
  const port = closedPort();
  const result = spawnSync('bash', ['-c', `
    source "${RUN_SH}"
    eval "$(sed -n '/^step_platform_reverify() {$/,/^}$/p' "${RUN_SH}")"
    cd "${dir}"; mkdir -p .ironbee/artifacts; echo 1 > .ironbee/app.exit
    IRONBEE_BITBUCKET_HOME="${ROOT}"; IRONBEE_STATE="$PWD/.ironbee"; STEP_FAILED=''
    PLAN_cli_args=$'--port\\n${String(port)}\\n--json'; PLAN_target_port='${String(port)}'; PLAN_verification_type=web
    INPUT_APP_RESTART_COMMAND="$RESTART"; INPUT_APP_START_COMMAND="$START"; INPUT_APP_BUILD_COMMAND=''
    run_step platform-reverify "Re-verify after the fix" step_platform_reverify
    echo "code=$PLATFORM_REVERIFY_exit_code"
  `], { encoding: 'utf8', env: { PATH: `${cli.bin}${path.delimiter}${process.env.PATH}`, RESTART: restart, START: start, ...env } });
  return { dir, stdout: result.stdout, notes: cli.notes(), job: fs.readFileSync(path.join(dir, '.ironbee', 'artifacts', 'job.json'), 'utf8') };
}

test('reverify: the pipe\'s own restart is watched as the first start was', () => {
  const run = reverify({ restart: '', start: 'sleep 1; echo crashed at boot; exit 4', seconds: 30 });
  assert.match(run.stdout, /ERROR:\x1b\[0m the application exited with status 4 before port \d+ accepted a connection, so the run stopped waiting for it\. The last lines of its log \(app\.log\):\ncrashed at boot\n/);
  assert.match(run.stdout, /^code=2$/m);
  assert.equal(run.notes, 'signalled\n');
  assert.match(run.job, /^\{"error":\{"message":"the application exited with status 4 /);
});

// The restarted application sees the job's environment as the first start did:
// a port variable of its own left as it was, and one named as the watch's is
// too, which it would not be were the watch's set before the restart.
test('reverify: the restarted application gets no port of the pipe\'s', () => {
  const run = reverify({
    restart: '',
    start: 'env > app-env.tmp && mv app-env.tmp app-env.txt; sleep 30',
    seconds: 2,
    env: { APP_PORT: '8081', WATCH_PORT: 'the job\'s own' },
  });
  try {
    const seen = fs.readFileSync(path.join(run.dir, 'app-env.txt'), 'utf8');
    assert.match(seen, /^APP_PORT=8081$/m);
    assert.match(seen, /^WATCH_PORT=the job's own$/m);
  } finally {
    spawnSync('bash', ['-c', `kill -- -"$(cat '${path.join(run.dir, '.ironbee', 'app.pid')}')"`]);
  }
});

// A restart command runs to completion and starts nothing this pipe watches:
// the status left from the first start says nothing about what it restarted.
test('reverify: an APP_RESTART_COMMAND is not watched', () => {
  const run = reverify({ restart: 'echo restarted', start: 'exit 1', seconds: 2 });
  assert.doesNotMatch(run.stdout, /the application exited/);
  assert.match(run.stdout, /^code=0$/m);
  assert.equal(run.notes, '');
  assert.equal(JSON.parse(run.job).id, 'j1');
});

// ─── The Bitbucket context ───────────────────────────────────────────────────

// Bitbucket names no event. A pull request pipeline has its pull request, and
// a `custom:` or scheduled one says what it is through EVENT_NAME.
test('context: the event is the one EVENT_NAME names, else a pull request or a push', () => {
  assert.equal(bash('bitbucket_event_name "" 12').trim(), 'merge_request');
  assert.equal(bash('bitbucket_event_name "" ""').trim(), 'push');
  assert.equal(bash('bitbucket_event_name manual ""').trim(), 'manual');
  assert.equal(bash('bitbucket_event_name schedule ""').trim(), 'schedule');
  assert.equal(bash('bitbucket_event_name push 12').trim(), 'push');
});

test('context: only a repository Bitbucket calls public is not private', () => {
  assert.equal(bash('bitbucket_repository_private false').trim(), 'false');
  assert.equal(bash('bitbucket_repository_private true').trim(), 'true');
  assert.equal(bash('bitbucket_repository_private ""').trim(), 'true');
});

// A push measures from where it left its destination branch, as the fetch put
// that branch; nothing when either is unknown, and the plan takes the parent.
test('context: a push\'s base is the merge base with its destination branch', () => {
  const dir = tempDir();
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const commit = (name) => {
    fs.writeFileSync(path.join(dir, name), `${name}\n`);
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  commit('init');
  const forkPoint = commit('main-1');
  git('checkout', '-q', '-b', 'feature');
  commit('feature-1');
  const tip = commit('feature-2');
  git('checkout', '-q', 'main');
  commit('main-2');
  git('update-ref', 'refs/remotes/origin/main', 'main');

  assert.equal(bash(`cd "${dir}"; bitbucket_push_base ${tip} main`).trim(), forkPoint);
  assert.equal(bash(`cd "${dir}"; bitbucket_push_base ${tip} ""`).trim(), '');
  assert.equal(bash(`cd "${dir}"; bitbucket_push_base ${tip} develop`).trim(), '');
  assert.equal(bash(`cd "${dir}"; bitbucket_push_base "" main`).trim(), '');
});

// In a history without file contents a missing commit is fetched from the URL
// the history came from, and a server hands back a tip a force-push left
// behind. The check that the base is here must say it is not, and fetch
// nothing.
test('context: the check that a commit is in the clone fetches nothing', () => {
  const root = tempDir();
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
  const upstream = path.join(root, 'up');
  fs.mkdirSync(upstream);
  git(upstream, 'init', '-q', '-b', 'main');
  for (const name of ['a', 'b']) {
    fs.writeFileSync(path.join(upstream, 'app.txt'), `${name}\n`);
    git(upstream, 'add', 'app.txt');
    git(upstream, 'commit', '-q', '-m', name);
  }
  git(upstream, 'checkout', '-q', '-b', 'topic');
  fs.writeFileSync(path.join(upstream, 'app.txt'), 'amended away\n');
  git(upstream, 'commit', '-q', '-am', 'amended away');
  const gone = git(upstream, 'rev-parse', 'HEAD');
  const bare = path.join(root, 'shop.git');
  git(root, 'clone', '-q', '--bare', upstream, bare);
  git(bare, 'config', 'uploadpack.allowFilter', 'true');
  git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(upstream, 'push', '-q', '-f', bare, 'main:topic');
  assert.equal(git(bare, 'cat-file', '-t', gone), 'commit');

  const url = 'https://bitbucket.org/ironbee/shop.git';
  const env = { HOME: path.join(root, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' };
  fs.mkdirSync(env.HOME);
  execFileSync('git', ['config', '--global', `url.file://${bare}.insteadOf`, url], { env: { ...process.env, ...env } });
  const dir = path.join(root, 'build');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${bare}`, dir], { env: { ...process.env, ...env } });
  execFileSync('git', ['fetch', '-q', '--unshallow', '--filter=blob:none', url, '+refs/heads/*:refs/remotes/origin/*'], { cwd: dir, env: { ...process.env, ...env } });
  const packs = () => fs.readdirSync(path.join(dir, '.git', 'objects', 'pack')).sort().join(' ');
  const before = packs();

  const check = (sha) => bash(`cd "${dir}"; REPOSITORY_URL=${url}; if commit_in_clone ${sha}; then echo yes; else echo no; fi`, env).trim();
  assert.equal(check(gone), 'no');
  assert.equal(packs(), before);
  assert.equal(check(git(dir, 'rev-parse', 'HEAD')), 'yes');
  // What the check did not do: a plain one fetches the tip back.
  assert.equal(spawnSync('git', ['cat-file', '-e', `${gone}^{commit}`], { cwd: dir, env: { ...process.env, ...env } }).status, 0);
});

// The step's uuid carries braces, which the link escapes.
test('context: the artifacts link is the step\'s page', () => {
  assert.equal(
    bash('bitbucket_step_url https://bitbucket.org ironbee/shop 41 "{8f1c-22}"').trim(),
    'https://bitbucket.org/ironbee/shop/pipelines/results/41/steps/%7B8f1c-22%7D',
  );
});

// ─── The outputs report ──────────────────────────────────────────────────────

function outputsEnv(assignments) {
  const dir = tempDir();
  bash(`IRONBEE_STATE="${dir}"; ${assignments} write_outputs_env`);
  return Object.fromEntries(
    fs.readFileSync(path.join(dir, 'outputs.env'), 'utf8').trim().split('\n').map((line) => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1)];
    }),
  );
}

test('outputs.env: written with every name even before anything ran', () => {
  assert.deepEqual(outputsEnv(''), {
    IRONBEE_VERDICT: '',
    IRONBEE_MODE: '',
    IRONBEE_JOB_ID: '',
    IRONBEE_JOB_URL: '',
    IRONBEE_ARTIFACTS_URL: '',
    IRONBEE_PLATFORM_PUBLISHES: 'false',
  });
});

// The action's expressions: the re-verified job's answer first, then the first.
test('outputs.env: the re-verified job wins over the first', () => {
  const env = outputsEnv(`PLAN_mode=platform JOB_verdict=fail JOB_job_id=j1 JOB_job_url=u1 JOB_platform_publishes=false
    JOB_REVERIFIED_verdict=pass JOB_REVERIFIED_job_id=j2 JOB_REVERIFIED_job_url=u2 JOB_REVERIFIED_platform_publishes=true`);
  assert.equal(env.IRONBEE_VERDICT, 'pass');
  assert.equal(env.IRONBEE_MODE, 'platform');
  assert.equal(env.IRONBEE_JOB_ID, 'j2');
  assert.equal(env.IRONBEE_JOB_URL, 'u2');
  assert.equal(env.IRONBEE_PLATFORM_PUBLISHES, 'true');
});

test('outputs.env: local mode reads the agent\'s verdict and the artifacts link', () => {
  const env = outputsEnv('PLAN_mode=local VERDICT_status=fail UPLOAD_ARTIFACTS_artifact_url=https://bitbucket.org/ironbee/shop/pipelines/results/1/steps/%7Bs%7D');
  assert.equal(env.IRONBEE_VERDICT, 'fail');
  assert.equal(env.IRONBEE_ARTIFACTS_URL, 'https://bitbucket.org/ironbee/shop/pipelines/results/1/steps/%7Bs%7D');
  assert.equal(env.IRONBEE_PLATFORM_PUBLISHES, 'false');
});

// The step's `output-variables:` are read from a file Bitbucket names; the
// lines are added to what the step wrote there itself.
test('output variables: the outputs are appended to the step\'s variables file', () => {
  const dir = tempDir();
  const variables = path.join(dir, 'pipelines-variables');
  fs.writeFileSync(variables, 'MINE=1\n');
  bash(`IRONBEE_STATE="${dir}"; PLAN_mode=platform JOB_verdict=pass write_outputs_env; write_output_variables`, {
    BITBUCKET_PIPELINES_VARIABLES_PATH: variables,
  });
  const lines = fs.readFileSync(variables, 'utf8').trim().split('\n');
  assert.equal(lines[0], 'MINE=1');
  assert.ok(lines.includes('IRONBEE_VERDICT=pass'));
  assert.ok(lines.includes('IRONBEE_MODE=platform'));
});

test('output variables: a file the pipe cannot reach is left alone', () => {
  const dir = tempDir();
  bash(`IRONBEE_STATE="${dir}"; write_outputs_env; write_output_variables`, {
    BITBUCKET_PIPELINES_VARIABLES_PATH: path.join(dir, 'missing', 'variables'),
  });
  assert.equal(fs.existsSync(path.join(dir, 'missing')), false);
});

// ─── What is verified: a web application or an API ───────────────────────────

/**
 * A step function of run.sh, run as run_step runs it: after the helpers, in a
 * shell with `vars` as its own variables (run.sh keeps the inputs unexported),
 * under `set -eo pipefail`, its outputs to IRONBEE_OUTPUT.
 */
function runStepFunction(name, vars, cwd, env) {
  const text = fs.readFileSync(RUN_SH, 'utf8');
  const start = text.indexOf(`\n${name}() {\n`);
  assert.notEqual(start, -1, `${name} not found`);
  const fn = text.slice(start + 1, text.indexOf('\n}\n', start) + 2);
  const quote = (value) => `'${String(value).replace(/'/g, '\'\\\'\'')}'`;
  const assignments = Object.entries(vars).map(([key, value]) => `${key}=${quote(value)}`).join('\n');
  return spawnSync('bash', ['-c', `source "${RUN_SH}"\n${fn}\n${assignments}\nset -eo pipefail\n${name}`], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, IRONBEE_BITBUCKET_HOME: ROOT, IRONBEE_OUTPUT: path.join(cwd, 'step-output'), ...env },
  });
}

/** A directory whose `ironbee` prints the arguments it was called with. */
function cliStub() {
  const bin = tempDir();
  fs.writeFileSync(path.join(bin, 'ironbee'), '#!/usr/bin/env bash\nprintf \'argv=%s\\n\' "$*"\n', { mode: 0o755 });
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}

// The CLI's target word comes from the plan, in both places the CLI runs, and
// everything else it is handed stays as it was.
test('platform run: the CLI gets the target word, and everything else as before', () => {
  for (const type of ['api', 'web']) {
    const dir = tempDir();
    const result = runStepFunction('step_platform_verify', {
      PLAN_cli_args: '--port\n3000\n--pr\n7\n--json',
      PLAN_verification_type: type,
      INPUT_APP_SECRET_HEADERS: 'X-Bypass: s3cret',
      INPUT_VERIFICATION_PROMPT: '',
    }, dir, cliStub());
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(fs.readFileSync(path.join(dir, '.ironbee', 'raw-output.txt'), 'utf8'),
      new RegExp(`^argv=verify run ${type} --port 3000 --pr 7 --json --secret-header X-Bypass: s3cret$`, 'm'));
  }
});

test('re-verification: the CLI gets the same target word', () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, '.ironbee', 'artifacts'), { recursive: true });
  const result = runStepFunction('step_platform_reverify', {
    PLAN_cli_args: '--port\n3000\n--json',
    PLAN_verification_type: 'api',
    INPUT_APP_SECRET_HEADERS: '',
    INPUT_APP_START_COMMAND: 'true',
    INPUT_VERIFICATION_PROMPT: '',
  }, dir, cliStub());
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(fs.readFileSync(path.join(dir, '.ironbee', 'raw-output.txt'), 'utf8'), /^argv=verify run api --port 3000 --json$/m);
});

/** The re-verification step alone, after a fix round that wrote its account, and the prompt file it handed the CLI. */
function reverifyPromptOf(prompt, context) {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, '.ironbee', 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.ironbee', 'fix-summary.txt'), 'Fixed the discount check.\n');
  const bin = tempDir();
  const log = path.join(bin, 'prompt');
  fs.writeFileSync(path.join(bin, 'ironbee'), [
    '#!/usr/bin/env bash',
    `prev=""; for arg in "$@"; do if [ "$prev" = --prompt-file ]; then cat "$arg" > "${log}"; fi; prev="$arg"; done`,
    '',
  ].join('\n'), { mode: 0o755 });
  const result = runStepFunction('step_platform_reverify', {
    PLAN_cli_args: '--json',
    PLAN_verification_type: 'web',
    INPUT_APP_SECRET_HEADERS: '',
    INPUT_APP_RESTART_COMMAND: 'true',
    INPUT_VERIFICATION_PROMPT: prompt,
    INPUT_VERIFICATION_CONTEXT: context,
  }, dir, { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return fs.readFileSync(log, 'utf8');
}

test('re-verification: the context goes with it, then the fix round\'s account', () => {
  const context = 'Sign in as demo@example.com with the password in the login hint.';
  const prompted = reverifyPromptOf('Focus on the checkout', context);
  assert.equal(prompted.indexOf(`Focus on the checkout\n\nAbout the environment under test:\n${context}\n\nFixes have already been applied`), 0);
  assert.match(prompted, /\nFixed the discount check\.\n$/);

  assert.equal(reverifyPromptOf('', context).indexOf(`About the environment under test:\n${context}\n\nFixes have already been applied`), 0);

  const plain = reverifyPromptOf('Focus on the checkout', '');
  assert.match(plain, /^Focus on the checkout\n\nFixes have already been applied/);
  assert.doesNotMatch(plain, /environment under test/);
});

/** The configuration the local engine writes, for `vars`. */
function localConfig(vars) {
  const dir = tempDir();
  const result = runStepFunction('step_configure_ironbee', {
    INPUT_IRONBEE_COLLECTOR_URL: '',
    INPUT_IRONBEE_BROWSER_DEVTOOLS: 'true',
    INPUT_IRONBEE_BACKEND_DEVTOOLS: 'false',
    INPUT_IRONBEE_NODE_DEVTOOLS: 'true',
    INPUT_IRONBEE_PYTHON_DEVTOOLS: 'false',
    INPUT_IRONBEE_TERMINAL_DEVTOOLS: 'false',
    INPUT_IRONBEE_EXTRA_CONFIG: '',
    ...vars,
  }, dir, {});
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(fs.readFileSync(path.join(dir, '.ironbee', 'config.json'), 'utf8'));
}

test('local run: an API turns the backend DevTools on and the browser off, last of all', () => {
  const web = localConfig({ PLAN_verification_type: 'web' });
  assert.deepEqual([web.browser.enable, web.backend.enable, web.node.enable], [true, false, true]);

  const api = localConfig({ PLAN_verification_type: 'api' });
  assert.deepEqual([api.browser.enable, api.backend.enable, api.node.enable], [false, true, true]);

  // A setting that turns the browser back on, or the backend off, loses: no
  // browser is installed, and the backend is what calls the API.
  const overridden = localConfig({
    PLAN_verification_type: 'api',
    INPUT_IRONBEE_EXTRA_CONFIG: '{"browser":{"enable":true},"backend":{"enable":false,"additionalVerifyPatterns":["api/**"]}}',
  });
  assert.equal(overridden.browser.enable, false);
  assert.equal(overridden.backend.enable, true);
  assert.deepEqual(overridden.backend.additionalVerifyPatterns, ['api/**']);
});

// ─── The gate knows whether a fix was applied ────────────────────────────────

test('gate: a not_applicable after a fix fails the step, and without one passes', () => {
  const { UNVERIFIED_FIX_MESSAGE, NOT_APPLICABLE_NOTICE } = require('../scripts/gate.js');
  const gate = (vars) => runStepFunction('step_gate', vars, tempDir(), {});
  const platform = { PLAN_mode: 'platform', PLATFORM_VERIFY_exit_code: '1', JOB_verdict: 'not_applicable' };

  const fixed = gate({ ...platform, PLAN_can_fix: 'true', PLATFORM_FIX_fixed: 'true' });
  assert.equal(fixed.status, 1);
  assert.ok(fixed.stdout.includes(UNVERIFIED_FIX_MESSAGE), fixed.stdout);

  const untouched = gate(platform);
  assert.equal(untouched.status, 0, untouched.stdout + untouched.stderr);
  assert.ok(untouched.stdout.includes(NOT_APPLICABLE_NOTICE), untouched.stdout);

  const local = gate({ PLAN_mode: 'local', PLAN_can_fix: 'true', VERDICT_status: 'not_applicable', CLAUDE_VERIFY_fixed: 'true' });
  assert.equal(local.status, 1);
  assert.ok(local.stdout.includes(UNVERIFIED_FIX_MESSAGE), local.stdout);
  assert.equal(gate({ PLAN_mode: 'local', VERDICT_status: 'not_applicable' }).status, 0);
});

// A verify-only run's agent may still change files, and its fixed flag says so,
// but nothing it changed is kept: that is no fix, and a final not_applicable
// is the green answer it would be without one.
test('gate: a verify-only run\'s changed files are no fix, and its not_applicable passes', () => {
  const run = runStepFunction('step_gate', {
    PLAN_mode: 'local', PLAN_can_fix: 'false', CLAUDE_VERIFY_fixed: 'true', VERDICT_status: 'not_applicable',
  }, tempDir(), {});
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout, /ERROR:|the fix is unverified/);
});
