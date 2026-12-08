'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

// pipe.sh is what Bitbucket starts: it moves the pipe's variables to the
// INPUT_<NAME>s run.sh reads, checks what the pipe cannot run without, gives
// git the credential, resolves the commit, and hands over to run.sh. Sourcing
// it defines its helpers and stops; running it runs the pipe end to end.
//
// Every run here has its own HOME, because pipe.sh writes git's global
// configuration, and allows git the file protocol alone, so nothing reaches
// bitbucket.org: a fetch the test does not point at a local repository fails
// at once, as it would without credentials.

const ROOT = path.join(__dirname, '..');
const PIPE_SH = path.join(ROOT, 'pipe.sh');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-sh-'));
}

function baseEnv(home) {
  return { PATH: process.env.PATH, HOME: home, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1' };
}

function bash(snippet, env, cwd) {
  const home = tempDir();
  return execFileSync('bash', ['-c', `source "${PIPE_SH}"; ${snippet}`], {
    encoding: 'utf8',
    cwd: cwd || home,
    env: { ...baseEnv(home), ...env },
  });
}

function gitRepo() {
  const dir = tempDir();
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>hi</h1>\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  return dir;
}

function head(dir) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function runPipe(dir, env, home) {
  const own = home || tempDir();
  return spawnSync('bash', [PIPE_SH], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...baseEnv(own),
      BITBUCKET_CLONE_DIR: dir,
      BITBUCKET_REPO_FULL_NAME: 'ironbee/shop',
      BITBUCKET_REPO_IS_PRIVATE: 'false',
      BITBUCKET_BRANCH: 'main',
      BITBUCKET_BUILD_NUMBER: '7',
      BITBUCKET_COMMIT: head(dir),
      ...env,
    },
  });
}

// ─── The variables ───────────────────────────────────────────────────────────

// A component input given an empty value is empty; one not given takes its
// default. A pipe variable is the same: passed empty is a value.
test('variables: each arrives as INPUT_<NAME>, with its default where the step passed none', () => {
  const printed = bash(
    'map_variables; printf "%s|%s|%s|%s" "$INPUT_VERIFICATION_MODE" "$INPUT_CLAUDE_CODE_MAX_TURNS" "[$INPUT_IRONBEE_CLI_VERSION]" "$INPUT_WORKING_DIRECTORY"',
    { VERIFICATION_MODE: 'platform', IRONBEE_CLI_VERSION: '' },
  );
  assert.equal(printed, 'platform|100|[]|.');
});

// The variables reach every process the pipe starts. Under their own names
// they are gone; as INPUT_* they reach run.sh, which takes them back out.
test('variables: the variables themselves leave the environment', () => {
  const printed = bash(
    'map_variables; bash -c \'printf "%s|%s|%s" "${IRONBEE_API_KEY:-unset}" "${BITBUCKET_OAUTH_TOKEN:-unset}" "$INPUT_IRONBEE_API_KEY"\'',
    { IRONBEE_API_KEY: 'ib-secret', BITBUCKET_OAUTH_TOKEN: 'bb-secret' },
  );
  assert.equal(printed, 'unset|unset|ib-secret');
});

test('variables: a step outside Bitbucket Pipelines is refused', () => {
  const result = spawnSync('bash', ['-c', `source "${PIPE_SH}"; map_variables; validate_variables`], {
    encoding: 'utf8',
    env: baseEnv(tempDir()),
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /ERROR:.*BITBUCKET_REPO_FULL_NAME and BITBUCKET_COMMIT are not set/);
});

// EVENT_NAME is typed by a person, where GitLab's pipeline source is not: a
// typo would quietly run a pipeline as some other event.
test('variables: EVENT_NAME takes the four events and nothing else', () => {
  const context = { BITBUCKET_REPO_FULL_NAME: 'ironbee/shop', BITBUCKET_COMMIT: 'a'.repeat(40) };
  for (const event of ['', 'merge_request', 'push', 'manual', 'schedule']) {
    assert.equal(bash('map_variables; validate_variables && echo ok', { ...context, EVENT_NAME: event }).trim(), 'ok', event);
  }
  const result = spawnSync('bash', ['-c', `source "${PIPE_SH}"; map_variables; validate_variables`], {
    encoding: 'utf8',
    env: { ...baseEnv(tempDir()), ...context, EVENT_NAME: 'nightly' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /EVENT_NAME must be one of merge_request, push, manual, schedule \(got 'nightly'\)/);
});

// ─── Git ─────────────────────────────────────────────────────────────────────

// The helper answers with the step's token when the git it serves has it in
// its environment, and with nothing when it does not: the agent's never does.
test('git: the credential for bitbucket.org is x-token-auth with the step token', () => {
  const query = (token) => 'printf "protocol=https\\nhost=bitbucket.org\\npath=ironbee/shop.git\\n\\n" | '
    + `${token} git credential fill`;
  const filled = bash(`configure_git; ${query('BITBUCKET_OAUTH_TOKEN=bb-secret')}`, { GIT_TERMINAL_PROMPT: '0' });
  assert.match(filled, /^username=x-token-auth$/m);
  assert.match(filled, /^password=bb-secret$/m);

  const bare = bash(`configure_git; ${query('')}`, { GIT_TERMINAL_PROMPT: '0' });
  assert.match(bare, /^password=$/m);
});

// The clone is mounted from the build container, owned by whoever cloned it.
test('git: the clone is a safe directory', () => {
  const printed = bash('configure_git; git config --global --get-all safe.directory', {
    BITBUCKET_CLONE_DIR: '/opt/atlassian/pipelines/agent/build',
  });
  assert.equal(printed.trim(), '/opt/atlassian/pipelines/agent/build');
});

// A pull request pipeline names its commit by 12 characters.
test('git: a short commit is resolved to the full hash, an unknown one left alone', () => {
  const dir = gitRepo();
  const full = head(dir);
  assert.equal(bash('resolve_commit; printf "%s" "$BITBUCKET_COMMIT"', { BITBUCKET_COMMIT: full.slice(0, 12) }, dir), full);
  assert.equal(bash('resolve_commit; printf "%s" "$BITBUCKET_COMMIT"', { BITBUCKET_COMMIT: 'abcdef123456' }, dir), 'abcdef123456');
});

// ─── The pipe, end to end ────────────────────────────────────────────────────

// The build workflow's smoke path: verification switched off on a push. The
// plan says "nothing to do", every step after it is skipped, and the pipe ends
// green.
test('pipe: VERIFICATION_AUTO off on a push ends green having done nothing', () => {
  const dir = gitRepo();
  const result = runPipe(dir, { VERIFICATION_AUTO: 'false' });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /NOTICE:.*IronBee verification skipped — VERIFICATION_AUTO is off, and push/);
  assert.doesNotMatch(result.stdout, /Install IronBee CLI/);
  assert.doesNotMatch(result.stdout, /Fail the job when the verification did/);
  const env = fs.readFileSync(path.join(dir, '.ironbee', 'outputs.env'), 'utf8');
  assert.match(env, /^IRONBEE_MODE=$/m);
  assert.match(env, /^IRONBEE_PLATFORM_PUBLISHES=false$/m);
  // What the step's `artifacts:` keeps exists even when nothing ran.
  assert.ok(fs.statSync(path.join(dir, '.ironbee', 'upload')).isDirectory());
});

// A pull request pipeline is the pull request's event without anyone saying so.
test('pipe: a pull request pipeline is a merge_request event', () => {
  const dir = gitRepo();
  const result = runPipe(dir, { VERIFICATION_AUTO: 'false', BITBUCKET_PR_ID: '12' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /VERIFICATION_AUTO is off, and merge_request is not a run anyone asked for by name/);
});

// A `custom:` pipeline run by hand says so, and a manual run is never switched
// off: the plan runs, and refuses here only for the missing key.
test('pipe: EVENT_NAME manual is a run somebody asked for by name', () => {
  const dir = gitRepo();
  const result = runPipe(dir, { VERIFICATION_AUTO: 'false', EVENT_NAME: 'manual' });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /verification skipped/);
  assert.match(result.stdout, /ERROR:.*IRONBEE_API_KEY is required/);
});

// A plan that refuses ends the pipe red before anything is installed, and with
// no mode there is no gate to run.
test('pipe: a refused plan ends red, before any install', () => {
  const dir = gitRepo();
  const result = runPipe(dir, { VERIFICATION_AUTO: 'true', IRONBEE_API_KEY: '' });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /ERROR:.*IRONBEE_API_KEY is required/);
  assert.match(result.stdout, /ERROR:.*Resolve the verification plan: process completed with exit code 1/);
  assert.doesNotMatch(result.stdout, /Install IronBee CLI/);
  assert.doesNotMatch(result.stdout, /Fail the job when the verification did/);
});

test('pipe: a mistyped EVENT_NAME ends red before any step', () => {
  const dir = gitRepo();
  const result = runPipe(dir, { VERIFICATION_AUTO: 'false', EVENT_NAME: 'nightly' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /EVENT_NAME must be one of/);
  assert.doesNotMatch(result.stdout, /Fetch git history for diff/);
});

// The cache lives in the clone, and the fix detection reads `git status` — so a
// restored cache must not look like a change.
test('pipe: the Playwright cache in the clone is invisible to git', () => {
  const dir = gitRepo();
  fs.mkdirSync(path.join(dir, '.cache', 'ms-playwright', 'chromium-1'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.cache', 'ms-playwright', 'chromium-1', 'chrome'), 'binary');
  runPipe(dir, { VERIFICATION_AUTO: 'false' });

  const status = execFileSync('git', ['status', '--porcelain', '--', ':(exclude).ironbee'], { cwd: dir, encoding: 'utf8' });
  assert.equal(status, '');
});

// The clone's `origin` is the Pipelines proxy, out of a pipe's reach: the
// history comes from the repository's own URL, and lands where a fetch from
// `origin` would put it.
test('pipe: the history is fetched from the repository URL into origin/<branch>', () => {
  const upstream = gitRepo();
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(upstream, 'branch', '-M', 'main');
  git(upstream, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(upstream, 'feature.txt'), 'f\n');
  git(upstream, 'add', '.');
  git(upstream, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'feature');
  const bare = path.join(tempDir(), 'shop.git');
  git(upstream, 'clone', '-q', '--bare', upstream, bare);

  const clone = path.join(tempDir(), 'build');
  execFileSync('git', ['clone', '-q', '--depth', '1', '--branch', 'feature', `file://${bare}`, clone]);
  const home = tempDir();
  execFileSync('git', ['config', '--global', `url.file://${bare}.insteadOf`, 'https://bitbucket.org/ironbee/shop.git'], {
    env: { ...baseEnv(home) },
  });

  const result = runPipe(clone, {
    VERIFICATION_AUTO: 'false',
    BITBUCKET_PR_ID: '3',
    BITBUCKET_BRANCH: 'feature',
    BITBUCKET_PR_DESTINATION_BRANCH: 'main',
  }, home);

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(git(clone, 'rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(git(clone, 'rev-parse', 'origin/main'), git(bare, 'rev-parse', 'main'));
});

/**
 * The repository on "bitbucket.org", serving a filtered fetch as Bitbucket
 * Cloud does: `feature` off `main`, `app.txt` changed in every commit.
 * Returns a home whose git sends the repository's URL there, a one-commit-deep
 * clone of a branch, the fork point, and the served repository.
 */
function upstreamWithContents() {
  const upstream = tempDir();
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
  const commit = (text) => {
    fs.writeFileSync(path.join(upstream, 'app.txt'), `${text}\n`);
    git(upstream, 'add', 'app.txt');
    git(upstream, 'commit', '-q', '-m', text);
    return git(upstream, 'rev-parse', 'HEAD');
  };
  git(upstream, 'init', '-q', '-b', 'main');
  const forkPoint = commit('fork point');
  git(upstream, 'checkout', '-q', '-b', 'feature');
  commit('feature 1');
  commit('feature 2');
  git(upstream, 'checkout', '-q', 'main');
  commit('main 1');
  const bare = path.join(tempDir(), 'shop.git');
  git(upstream, 'clone', '-q', '--bare', upstream, bare);
  git(bare, 'config', 'uploadpack.allowFilter', 'true');
  git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const home = tempDir();
  execFileSync('git', ['config', '--global', `url.file://${bare}.insteadOf`, 'https://bitbucket.org/ironbee/shop.git'], {
    env: { ...baseEnv(home) },
  });
  const clone = (branch) => {
    const dir = path.join(tempDir(), 'build');
    execFileSync('git', ['clone', '-q', '--depth', '1', '--branch', branch, `file://${bare}`, dir]);
    return dir;
  };
  return { home, clone, forkPoint, bare };
}

// The whole history of a large repository is mostly file contents the run
// never reads. The commits and trees alone answer whether two
// commits differ, and a diff fetches the contents it shows, from the
// repository's URL: the clone's `origin` is out of a pipe's reach.
test('pipe: the history comes without file contents, and a diff fetches the ones it reads', () => {
  const { home, clone } = upstreamWithContents();
  const dir = clone('feature');
  const result = runPipe(dir, {
    VERIFICATION_AUTO: 'false',
    BITBUCKET_REPO_IS_PRIVATE: 'false',
    BITBUCKET_PR_ID: '3',
    BITBUCKET_BRANCH: 'feature',
    BITBUCKET_PR_DESTINATION_BRANCH: 'main',
  }, home);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: baseEnv(home) }).trim();
  assert.equal(git('rev-parse', '--is-shallow-repository'), 'false');
  assert.match(git('rev-list', '--objects', '--missing=print', 'HEAD', 'origin/main'), /^\?[0-9a-f]{40,64}$/m);
  assert.equal(git('config', 'remote.https://bitbucket.org/ironbee/shop.git.promisor'), 'true');

  // The comparison the plan step makes, with nowhere to fetch from: a home that
  // does not send the URL anywhere, and only the file protocol allowed. A fetch
  // would fail the command (128).
  const offline = spawnSync('git', ['diff', '--quiet', '--no-ext-diff', 'HEAD~2', 'HEAD'], { cwd: dir, env: baseEnv(tempDir()) });
  assert.equal(offline.status, 1);
  // A diff that shows the contents cannot get them there.
  assert.equal(spawnSync('git', ['diff', 'HEAD~2', 'HEAD'], { cwd: dir, env: baseEnv(tempDir()) }).status, 128);

  const diff = git('diff', 'origin/main...HEAD');
  assert.match(diff, /^-fork point$/m);
  assert.match(diff, /^\+feature 2$/m);
});

// A server can offer filters and refuse this one, and git saves the filter in
// the clone before it asks. Left there, the plain fetches would ask with it
// too, and the clone would stay shallow.
test('pipe: a refused filter leaves no setting behind, and the whole history still arrives', () => {
  const { home, clone, forkPoint, bare } = upstreamWithContents();
  execFileSync('git', ['config', 'uploadpackfilter.allow', 'false'], { cwd: bare });
  const dir = clone('feature');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const before = git('config', '--local', '--list');
  const result = runPipe(dir, { VERIFICATION_AUTO: 'false', BITBUCKET_REPO_IS_PRIVATE: 'false', BITBUCKET_BRANCH: 'feature' }, home);

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(git('config', '--local', '--list'), before);
  assert.equal(git('rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(git('merge-base', 'HEAD', 'origin/main'), forkPoint);
  assert.doesNotMatch(git('rev-list', '--objects', '--missing=print', '--all'), /^\?/m);
});

// A filtered fetch can bring the whole history and still fail on one ref, a
// branch whose name clashes with a stale one here. The history stands with its
// settings: without them its left-out contents could not be read, and the
// plain fetch cannot mend a history that is already complete.
test('pipe: a filtered history that arrived stands when one ref fails', () => {
  const { home, clone } = upstreamWithContents();
  const dir = clone('feature');
  execFileSync('git', ['update-ref', 'refs/remotes/origin/main/old', 'HEAD'], { cwd: dir });
  const result = runPipe(dir, { VERIFICATION_AUTO: 'false', BITBUCKET_REPO_IS_PRIVATE: 'false', BITBUCKET_BRANCH: 'feature' }, home);

  assert.equal(result.status, 0, result.stdout + result.stderr);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: baseEnv(home) }).trim();
  assert.equal(git('rev-parse', '--is-shallow-repository'), 'false');
  assert.match(git('rev-list', '--objects', '--missing=print', 'HEAD'), /^\?[0-9a-f]{40,64}$/m);
  assert.equal(git('config', 'remote.https://bitbucket.org/ironbee/shop.git.promisor'), 'true');
  assert.match(git('diff', 'HEAD~2', 'HEAD'), /^-fork point$/m);
});

// In a private repository only the pipe's own calls carry the token a fetch of
// left-out contents needs, and the agent, the CLI and the step's later lines
// read old contents locally: the history comes whole, as before. A repository
// Bitbucket does not call public is private.
test('pipe: a private repository, or one not called public, gets the whole history', () => {
  for (const isPrivate of ['true', '']) {
    const { home, clone, forkPoint } = upstreamWithContents();
    const dir = clone('feature');
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    const before = git('config', '--local', '--list');
    const result = runPipe(dir, { VERIFICATION_AUTO: 'false', BITBUCKET_REPO_IS_PRIVATE: isPrivate, BITBUCKET_BRANCH: 'feature' }, home);

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(git('config', '--local', '--list'), before, isPrivate);
    assert.equal(git('rev-parse', '--is-shallow-repository'), 'false', isPrivate);
    assert.equal(git('merge-base', 'HEAD', 'origin/main'), forkPoint, isPrivate);
    assert.doesNotMatch(git('rev-list', '--objects', '--missing=print', '--all'), /^\?/m, isPrivate);
  }
});

// ─── The pipe, its tools stood in for ────────────────────────────────────────

/**
 * Stand-ins for what the pipe installs and calls. npm and npx install nothing;
 * `ironbee install` writes the files the real one does, and `ironbee verify`
 * adds its arguments to STUB_IRONBEE_ARGS and the prompt file it names to
 * STUB_PROMPT_LOG; `claude` keeps its
 * prompt in STUB_PROMPT, writes its session as the CLI does (the main agent's
 * `agents/main/` directory), submits the verdict STUB_VERDICT names (after
 * those STUB_VERDICTS lists, when set), stages STUB_GIT_ADD as an agent might
 * and, given
 * STUB_EDIT, edits that file as a fix would; `curl` keeps its arguments and the
 * headers it was handed, and answers 200 only with the header STUB_PASS names,
 * or STUB_STATUS whatever it was handed.
 */
function stubBin() {
  const bin = tempDir();
  const stub = (name, lines) => {
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${lines.join('\n')}\n`, { mode: 0o755 });
  };
  stub('npm', ['if [ "$1" = view ]; then echo 0.0.0; fi']);
  stub('npx', [':']);
  stub('jq', ['cat >/dev/null']);
  stub('ironbee', [
    'case "$1" in',
    '  --version) echo 0.0.0 ;;',
    '  install) mkdir -p .claude && echo "{}" > .mcp.json && echo "{}" > .claude/settings.json ;;',
    '  verify)',
    '    printf "%s\\n" "$*" >> "${STUB_IRONBEE_ARGS:-/dev/null}"',
    '    prev=""; for arg in "$@"; do if [ "$prev" = --prompt-file ]; then cat "$arg" > "${STUB_PROMPT_LOG:-/dev/null}"; fi; prev="$arg"; done',
    '    ;;',
    'esac',
  ]);
  stub('claude', [
    'if [ "$1" = --version ]; then echo 0.0.0; exit 0; fi',
    'cat > "$STUB_PROMPT"',
    'mkdir -p .ironbee/sessions/s1/agents/main',
    'printf \'{"status":"%s"}\' "$STUB_VERDICT" > .ironbee/sessions/s1/agents/main/verdict.json',
    'n=0; for status in ${STUB_VERDICTS:-$STUB_VERDICT}; do n=$((n + 1)); printf \'{"type":"verdict_write","timestamp":%s,"verdict":{"status":"%s"}}\\n\' "$n" "$status" >> .ironbee/sessions/s1/agents/main/actions.jsonl; done',
    'if [ -n "${STUB_GIT_ADD:-}" ]; then git add -- "$STUB_GIT_ADD"; fi',
    'if [ -n "${STUB_EDIT:-}" ]; then echo fixed >> "$STUB_EDIT"; fi',
  ]);
  stub('curl', [
    'printf "%s\\n" "$*" > "$STUB_CURL_ARGS"',
    ': > "$STUB_CURL_HEADERS"',
    'while [ $# -gt 0 ]; do',
    '  if [ "$1" = -H ]; then',
    '    shift',
    '    case "$1" in @*) cat "${1#@}" >> "$STUB_CURL_HEADERS" ;; *) echo "$1" >> "$STUB_CURL_HEADERS" ;; esac',
    '  fi',
    '  shift',
    'done',
    'if [ -n "${STUB_REDIRECT:-}" ]; then printf "302 %s" "$STUB_REDIRECT"; exit 0; fi',
    'if [ -n "${STUB_STATUS:-}" ]; then printf "%s " "$STUB_STATUS"; exit 0; fi',
    'if grep -qxF "$STUB_PASS" "$STUB_CURL_HEADERS"; then printf 200; else printf 403; fi',
  ]);
  return bin;
}

function commitFile(dir, file, content) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', file], { cwd: dir });
  return head(dir);
}

/** A local-mode push, with the agent's prompt as it was handed over. */
function localPipe(dir, env, home) {
  const prompt = path.join(tempDir(), 'prompt.md');
  const result = runPipe(dir, {
    PATH: `${stubBin()}${path.delimiter}${process.env.PATH}`,
    VERIFICATION_MODE: 'local',
    IRONBEE_API_KEY: 'ib-key',
    ANTHROPIC_API_KEY: 'sk-test',
    APP_START_COMMAND: 'npm start',
    APP_PORT: '4000',
    STUB_PROMPT: prompt,
    STUB_VERDICT: 'pass',
    ...env,
  }, home);
  return { result, prompt: fs.existsSync(prompt) ? fs.readFileSync(prompt, 'utf8') : '' };
}

/**
 * The repository on "bitbucket.org", as a local bare one: `main` (its default
 * branch) moved on after `feature` left it, by `mainAhead` more commits when
 * set, and `feature` carries two commits.
 * Returns a home whose git sends the repository's URL there.
 */
function upstreamWithFeature(mainAhead = 0) {
  const upstream = gitRepo();
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(upstream, 'branch', '-M', 'main');
  const forkPoint = commitFile(upstream, 'main-1.txt', 'm\n');
  git(upstream, 'checkout', '-q', '-b', 'feature');
  const featureParent = commitFile(upstream, 'feature-1.txt', 'f\n');
  commitFile(upstream, 'feature-2.txt', 'f\n');
  git(upstream, 'checkout', '-q', 'main');
  const mainParent = forkPoint;
  commitFile(upstream, 'main-2.txt', 'm\n');
  if (mainAhead > 0) {
    execFileSync('bash', ['-c', `for i in $(seq ${String(mainAhead)}); do git -c user.name=t -c user.email=t@t commit -q --allow-empty -m "main $i"; done`], { cwd: upstream });
  }
  const bare = path.join(tempDir(), 'shop.git');
  git(upstream, 'clone', '-q', '--bare', upstream, bare);
  const home = tempDir();
  execFileSync('git', ['config', '--global', `url.file://${bare}.insteadOf`, 'https://bitbucket.org/ironbee/shop.git'], {
    env: { ...baseEnv(home) },
  });
  const clone = (branch) => {
    const dir = path.join(tempDir(), 'build');
    execFileSync('git', ['clone', '-q', '--depth', '1', '--branch', branch, `file://${bare}`, dir]);
    return dir;
  };
  return { home, clone, forkPoint, featureParent, mainParent };
}

// Bitbucket names no commit a push started from: a push of a branch measures
// from where it left the repository's main branch, so every commit on it is read.
test('pipe: a local push of a branch diffs from where it left the main branch', () => {
  const { home, clone, forkPoint, featureParent } = upstreamWithFeature();
  const { result, prompt } = localPipe(clone('feature'), { BITBUCKET_BRANCH: 'feature' }, home);

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(prompt, new RegExp(`^Diff target: ${forkPoint}$`, 'm'));
  assert.doesNotMatch(prompt, new RegExp(featureParent));
});

// A depth of 50 after the unshallow made the clone shallow again, and a main
// that moved further than that hid the merge base: the push then read only its
// last commit, and said nothing.
test('pipe: a branch whose main moved far ahead still diffs from where it left main', () => {
  const { home, clone, forkPoint } = upstreamWithFeature(60);
  const dir = clone('feature');
  const { result, prompt } = localPipe(dir, { BITBUCKET_BRANCH: 'feature' }, home);

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(prompt, new RegExp(`^Diff target: ${forkPoint}$`, 'm'));
  assert.equal(execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: dir, encoding: 'utf8' }).trim(), 'false');
  assert.doesNotMatch(result.stdout, /measured from its commit's parent alone/);
});

// A git that predates the filter refuses the option. The history still arrives.
test('pipe: a git without the filter takes the whole history', () => {
  const { home, clone, forkPoint } = upstreamWithFeature(60);
  const dir = clone('feature');
  const real = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = tempDir();
  fs.writeFileSync(path.join(bin, 'git'), [
    '#!/bin/bash',
    'for arg in "$@"; do',
    `  case "$arg" in --filter=*) touch "${bin}/asked"; echo "error: unknown option" >&2; exit 129 ;; esac`,
    'done',
    `exec "${real}" "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  const result = runPipe(dir, {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    VERIFICATION_AUTO: 'false',
    BITBUCKET_REPO_IS_PRIVATE: 'false',
    BITBUCKET_BRANCH: 'feature',
  }, home);

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(fs.existsSync(path.join(bin, 'asked')), 'the filter was not asked for');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(git('merge-base', 'HEAD', 'origin/main'), forkPoint);
  assert.doesNotMatch(git('rev-list', '--objects', '--missing=print', '--all'), /^\?/m);
});

// When the base cannot be found, a push off the main branch says it reads its
// last commit alone.
test('pipe: a branch push that falls back to the parent says so', () => {
  const dir = gitRepo();
  const { result } = localPipe(dir, { BITBUCKET_BRANCH: 'feature' });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /WARNING:.*the repository's main branch could not be read, so this push of feature is measured from its commit's parent alone/);
});

// On the main branch itself the merge base is the commit, a changeset of
// nothing: the parent stands in.
test('pipe: a local push to the main branch diffs from the commit\'s parent', () => {
  const { home, clone, mainParent } = upstreamWithFeature();
  const { result, prompt } = localPipe(clone('main'), { BITBUCKET_BRANCH: 'main' }, home);

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(prompt, new RegExp(`^Diff target: ${mainParent}$`, 'm'));
});

// The main branch unreadable — here, nothing answers at bitbucket.org — leaves
// the parent, as before.
test('pipe: a local push diffs from the base the binding measures from, and names the application\'s port', () => {
  const dir = gitRepo();
  commitFile(dir, 'a.txt', 'a\n');
  const parent = head(dir);
  commitFile(dir, 'b.txt', 'b\n');
  const { result, prompt } = localPipe(dir, {});

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(prompt, new RegExp(`^Diff target: ${parent}$`, 'm'));
  assert.match(prompt, /^- Application port: 4000$/m);
});

// Fixing off: the agent is not asked to fix, and what it changed anyway lands
// nowhere.
test('pipe: a local run with VERIFICATION_APPLY_FIX off asks for no fix and lands none', () => {
  const dir = gitRepo();
  const { result, prompt } = localPipe(dir, {
    VERIFICATION_APPLY_FIX: 'false',
    STUB_EDIT: path.join(dir, 'index.html'),
  });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(prompt, /^You are running in CI\. Verify the code changes and report any issues found\.$/m);
  assert.match(prompt, /If verification fails, do not change any files/);
  assert.doesNotMatch(prompt, /fix the issues/);
  assert.doesNotMatch(result.stdout, /Create fix PR/);
});

test('pipe: a local run with VERIFICATION_APPLY_FIX on asks for the fix and lands it', () => {
  const dir = gitRepo();
  // Left by something before the agent ran: not the fix.
  fs.writeFileSync(path.join(dir, 'build.log'), 'built\n');
  // A failing cycle, the fix, and a passing one.
  // The agent also staged that stray file itself: the emptied index drops it.
  const { result, prompt } = localPipe(dir, { STUB_EDIT: path.join(dir, 'index.html'), STUB_VERDICTS: 'fail pass', STUB_GIT_ADD: 'build.log' });

  assert.match(prompt, /^3\. If verification fails, fix the issues and re-verify$/m);
  // Landing it needs the step's token, which this run does not have.
  assert.equal(result.status, 1);
  assert.match(result.stdout, /there are fixes to open a pull request for, and no BITBUCKET_OAUTH_TOKEN/);
  // The commit on the fix branch carries the fix alone, not what was lying there.
  const branch = execFileSync('git', ['branch', '--list', 'ironbee/fix-*', '--format=%(refname:short)'], { cwd: dir, encoding: 'utf8' }).trim();
  const files = execFileSync('git', ['show', '--name-only', '--format=', branch], { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(files, 'index.html');
  // The session is s1, read from its agent's directory, and its evidence is kept whole.
  assert.match(result.stdout, /\/sessions\/s1\)/);
  assert.ok(fs.existsSync(path.join(dir, '.ironbee', 'upload', 'sessions', 's1', 'agents', 'main', 'actions.jsonl')));
});

// The agent installs, builds and starts the application in its own run: what
// that wrote, on a run whose first cycle passed, is no fix.
test('pipe: a local run whose first cycle passes over a changed tree lands nothing', () => {
  const dir = gitRepo();
  const { result } = localPipe(dir, { STUB_EDIT: path.join(dir, 'index.html') });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /Create fix PR/);
  assert.equal(execFileSync('git', ['branch', '--list', 'ironbee/fix-*'], { cwd: dir, encoding: 'utf8' }), '');
});

// A setup path the repository ignores is skipped, as a whole-tree add skipped
// it, and the fix still lands.
test('pipe: a local run with IRONBEE_EXCLUDE_FILES off and an ignored .mcp.json still lands the fix', () => {
  const dir = gitRepo();
  commitFile(dir, '.gitignore', '.mcp.json\n');
  const { result } = localPipe(dir, {
    STUB_EDIT: path.join(dir, 'index.html'),
    STUB_VERDICTS: 'fail pass',
    IRONBEE_EXCLUDE_FILES: 'false',
  });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /there are fixes to open a pull request for, and no BITBUCKET_OAUTH_TOKEN/);
  const branch = execFileSync('git', ['branch', '--list', 'ironbee/fix-*', '--format=%(refname:short)'], { cwd: dir, encoding: 'utf8' }).trim();
  const files = execFileSync('git', ['show', '--name-only', '--format=', branch], { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(files, '.claude/settings.json\nindex.html');
});

// With the IronBee setup kept in the commits, it lands with the fix, though
// `ironbee install` wrote it before the snapshot.
test('pipe: a local run with IRONBEE_EXCLUDE_FILES off lands the IronBee setup with the fix', () => {
  const dir = gitRepo();
  const { result } = localPipe(dir, {
    STUB_EDIT: path.join(dir, 'index.html'),
    STUB_VERDICTS: 'fail pass',
    IRONBEE_EXCLUDE_FILES: 'false',
  });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /there are fixes to open a pull request for, and no BITBUCKET_OAUTH_TOKEN/);
  const branch = execFileSync('git', ['branch', '--list', 'ironbee/fix-*', '--format=%(refname:short)'], { cwd: dir, encoding: 'utf8' }).trim();
  const files = execFileSync('git', ['show', '--name-only', '--format=', branch], { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(files, '.claude/settings.json\n.mcp.json\nindex.html');
});

// A run whose agent changed nothing stages nothing, whatever else is lying in
// the tree.
test('pipe: a local run whose agent changed nothing lands nothing', () => {
  const dir = gitRepo();
  fs.writeFileSync(path.join(dir, 'build.log'), 'built\n');
  const { result } = localPipe(dir, {});

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /Create fix PR/);
  assert.equal(execFileSync('git', ['branch', '--list', 'ironbee/fix-*'], { cwd: dir, encoding: 'utf8' }), '');
});

// The exclude file and its patterns are the repository's, read from its root.
test('pipe: a working directory below the clone\'s root keeps the IronBee setup out of git', () => {
  const dir = gitRepo();
  commitFile(dir, 'web/index.html', '<h1>web</h1>\n');
  const { result } = localPipe(dir, { WORKING_DIRECTORY: 'web' });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  for (const file of ['web/.mcp.json', 'web/.claude/settings.json', 'web/.ironbee/config.json']) {
    execFileSync('git', ['check-ignore', '-q', file], { cwd: dir });
  }
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }), '');
});

/** A run against a deployed URL that answers only with the bypass header. */
function protectedDeployment(env) {
  const scratch = tempDir();
  const result = runPipe(gitRepo(), {
    PATH: `${stubBin()}${path.delimiter}${process.env.PATH}`,
    IRONBEE_API_KEY: 'ib-key',
    APP_URL: 'https://preview.example.com',
    APP_HEADERS: 'X-Plain: 1',
    APP_SECRET_HEADERS: 'X-Bypass: s3cret',
    STUB_PASS: 'X-Bypass: s3cret',
    STUB_CURL_ARGS: path.join(scratch, 'args'),
    STUB_CURL_HEADERS: path.join(scratch, 'headers'),
    ...env,
  });
  return {
    result,
    args: fs.readFileSync(path.join(scratch, 'args'), 'utf8'),
    headers: fs.readFileSync(path.join(scratch, 'headers'), 'utf8'),
  };
}

// A protection the secret headers bypass is not refused, and the secret is
// never on curl's command line.
// A redirect is not followed, so its target is named: a sign-in redirect to an
// identity provider, or http to https, is then visible in the log.
test('pipe: the reachability check names a redirect it does not follow', () => {
  const { result, args } = protectedDeployment({ VERIFICATION_MODE: 'platform', STUB_REDIRECT: 'https://idp.example.com/login' });

  assert.match(result.stdout, /WARNING:.*https:\/\/preview\.example\.com answers 302, redirecting to https:\/\/idp\.example\.com\/login\./);
  assert.match(args, /%\{http_code\} %\{redirect_url\}/);
  assert.doesNotMatch(args, /(^| )(-L|--location)( |$)/);
});

test('pipe: the reachability check sends the headers the platform run sends', () => {
  const { result, args, headers } = protectedDeployment({ VERIFICATION_MODE: 'platform' });

  assert.match(result.stdout, /https:\/\/preview\.example\.com answers 200/);
  assert.doesNotMatch(result.stdout, /deployment protection/);
  assert.equal(headers, 'X-Plain: 1\nX-Bypass: s3cret\n');
  assert.doesNotMatch(args, /s3cret/);
  // A redirect would carry them to another host, so none is followed.
  assert.doesNotMatch(args, /(^| )(-L|--location)( |$)/);
});

// Local mode does not use the headers, so neither does its check.
test('pipe: a local run\'s reachability check sends no headers', () => {
  const { result, args, headers } = protectedDeployment({ VERIFICATION_MODE: 'local', ANTHROPIC_API_KEY: 'sk-test' });

  assert.equal(result.status, 1);
  assert.equal(headers, '');
  assert.match(result.stdout, /ERROR:.*https:\/\/preview\.example\.com answers 403 — it is behind deployment protection/);
  assert.doesNotMatch(args, /(^| )(-L|--location)( |$)/);
});

// ─── What is verified: a web application or an API ───────────────────────────

// An API in the pipe: the plan says so, the configuration has the backend on
// and the browser off, no browser is installed, and the prompt asks for calls,
// not screenshots. A web application's run is as before.
test('pipe: a local API run installs no browser, and its prompt says it is verified by calling it', () => {
  const dir = gitRepo();
  const { result, prompt } = localPipe(dir, { VERIFICATION_TYPE: 'api' });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^Verifying an API, by calling it: the backend DevTools are on, the browser DevTools off, and no browser is installed$/m);
  assert.match(result.stdout, /Install IronBee DevTools/);
  assert.doesNotMatch(result.stdout, /Install Chromium and system dependencies/);
  const config = JSON.parse(fs.readFileSync(path.join(dir, '.ironbee', 'config.json'), 'utf8'));
  assert.deepEqual([config.browser.enable, config.backend.enable], [false, true]);
  assert.match(prompt, /## What is verified\nThe application is an API\. Verify it by calling it/);
  assert.match(prompt, /Save each request you made and the response it got there, one file per call\./);
  assert.doesNotMatch(prompt, /screenshots|recordings/);

  const web = localPipe(gitRepo(), {});
  assert.equal(web.result.status, 0, web.result.stdout + web.result.stderr);
  assert.match(web.result.stdout, /Install Chromium and system dependencies/);
  assert.doesNotMatch(web.prompt, /What is verified|is an API/);
  assert.match(web.prompt, /cycle-<N>\/screenshots\/\n.*cycle-<N>\/recordings\/\nExamples:/);
});

// An API answering 401 without credentials is the API answering, not a login
// page standing in front of it: said, and the run goes on, to the platform's
// API harness.
test('pipe: an API that refuses a call without credentials is a warning, a web application\'s a refusal', () => {
  for (const status of ['401', '403']) {
    const cli = path.join(tempDir(), 'cli');
    const api = protectedDeployment({ VERIFICATION_MODE: 'platform', VERIFICATION_TYPE: 'api', STUB_STATUS: status, STUB_IRONBEE_ARGS: cli, APP_HEADERS: '', APP_SECRET_HEADERS: '' });
    assert.match(api.result.stdout, new RegExp(`WARNING:\\S* https://preview\\.example\\.com answers ${status}\\. If the API needs credentials, give the platform them in APP_SECRET_HEADERS, or say in VERIFICATION_CONTEXT how to obtain them\\.`));
    assert.doesNotMatch(api.result.stdout, /deployment protection|Check the deployment is reachable: process completed/);
    assert.match(fs.readFileSync(cli, 'utf8'), /^verify run api --url https:\/\/preview\.example\.com\/? /m);

    const web = protectedDeployment({ VERIFICATION_MODE: 'platform', STUB_STATUS: status });
    assert.equal(web.result.status, 1, status);
    assert.match(web.result.stdout, new RegExp(`ERROR:\\S* https://preview\\.example\\.com answers ${status} — it is behind deployment protection\\.`));
  }
  assert.match(protectedDeployment({ VERIFICATION_MODE: 'platform', VERIFICATION_TYPE: 'api', STUB_STATUS: '200' }).result.stdout,
    /https:\/\/preview\.example\.com answers 200$/m);
});

// The headers reach the platform's run alone, so each engine is told only what
// works in it: the local agent has its prompt and nothing else. A check that
// sent secret headers and was still refused is told so.
test('pipe: an API\'s credentials advice follows the engine and what the check sent', () => {
  const platform = protectedDeployment({ VERIFICATION_MODE: 'platform', VERIFICATION_TYPE: 'api', STUB_STATUS: '401', APP_HEADERS: '', APP_SECRET_HEADERS: '' });
  assert.equal(platform.headers, '');
  assert.match(platform.result.stdout, /WARNING:\S* https:\/\/preview\.example\.com answers 401\. If the API needs credentials, give the platform them in APP_SECRET_HEADERS, or say in VERIFICATION_CONTEXT how to obtain them\.$/m);

  const carried = protectedDeployment({ VERIFICATION_MODE: 'platform', VERIFICATION_TYPE: 'api', STUB_STATUS: '403' });
  assert.equal(carried.headers, 'X-Plain: 1\nX-Bypass: s3cret\n');
  assert.match(carried.result.stdout, /WARNING:\S* https:\/\/preview\.example\.com answers 403 with the headers given\. Check that the credentials in them are valid for this API, or say in VERIFICATION_CONTEXT how to obtain them\.$/m);
  assert.doesNotMatch(carried.result.stdout, /give the platform them in APP_SECRET_HEADERS/);

  // Plain headers carry no credentials: the platform's advice stands.
  const plain = protectedDeployment({ VERIFICATION_MODE: 'platform', VERIFICATION_TYPE: 'api', STUB_STATUS: '401', APP_SECRET_HEADERS: '' });
  assert.equal(plain.headers, 'X-Plain: 1\n');
  assert.match(plain.result.stdout, /WARNING:\S* https:\/\/preview\.example\.com answers 401\. If the API needs credentials, give the platform them in APP_SECRET_HEADERS, or say in VERIFICATION_CONTEXT how to obtain them\.$/m);
  assert.doesNotMatch(plain.result.stdout, /with the headers given/);

  // The variables name headers, but the local check sends none: the advice
  // goes by what was sent.

  const local = protectedDeployment({ VERIFICATION_MODE: 'local', ANTHROPIC_API_KEY: 'sk-test', VERIFICATION_TYPE: 'api', STUB_STATUS: '403' });
  assert.equal(local.headers, '');
  const advice = local.result.stdout.split('\n').find((line) => line.includes('answers 403'));
  assert.match(advice, /WARNING:\S* https:\/\/preview\.example\.com answers 403\. If the API needs credentials, say in VERIFICATION_CONTEXT how the agent obtains them\.$/);
  assert.doesNotMatch(advice, /APP_SECRET_HEADERS|APP_HEADERS|platform/);
  assert.doesNotMatch(local.result.stdout, /deployment protection|Check the deployment is reachable: process completed/);
});

// ─── The context about the environment ───────────────────────────────────────

const CONTEXT = 'Sign in as demo@example.com with the password in the login hint.\nPayments are switched off here.';

/** A local run's prompt, its own directory and commit named alike so two runs' prompts compare. */
function localPromptOf(env) {
  const dir = gitRepo();
  const sha = head(dir);
  const { result, prompt } = localPipe(dir, env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return prompt.split(dir).join('<dir>').split(sha).join('<sha>');
}

// One local session verifies, fixes and verifies again, so the context in its
// prompt reaches the re-verification too.
test('pipe: a local run carries the context in a section of its own, with the prompt or without', () => {
  const prompted = localPromptOf({ VERIFICATION_PROMPT: 'Focus on the checkout', VERIFICATION_CONTEXT: CONTEXT });
  assert.match(prompted, new RegExp(`\n## Environment under test\n${CONTEXT}\n\n## Evidence\n`));
  assert.match(prompted, /\n## Additional Instructions\nFocus on the checkout\n\n## Task\n/);

  const alone = localPromptOf({ VERIFICATION_CONTEXT: CONTEXT });
  assert.match(alone, new RegExp(`\n## Environment under test\n${CONTEXT}\n`));
  assert.doesNotMatch(alone, /Additional Instructions/);

  // Trimmed, as the platform's text is.
  assert.equal(localPromptOf({ VERIFICATION_CONTEXT: `\n  ${CONTEXT} \n\n` }), alone);
});

test('pipe: an empty context adds nothing to a local run\'s prompt', () => {
  const before = localPromptOf({ VERIFICATION_PROMPT: 'Focus on the checkout' });
  for (const context of ['', ' \n ']) {
    assert.equal(localPromptOf({ VERIFICATION_PROMPT: 'Focus on the checkout', VERIFICATION_CONTEXT: context }), before);
  }
  assert.doesNotMatch(before, /Environment under test/);
});

/** A platform run on a deployed URL: the CLI's arguments, the prompt file they name, and the result. */
function platformPromptOf(env) {
  const scratch = tempDir();
  const args = path.join(scratch, 'args');
  const log = path.join(scratch, 'prompt');
  const { result } = protectedDeployment({
    VERIFICATION_MODE: 'platform', STUB_STATUS: '200', STUB_IRONBEE_ARGS: args, STUB_PROMPT_LOG: log, ...env,
  });
  return {
    result,
    args: fs.existsSync(args) ? fs.readFileSync(args, 'utf8') : '',
    prompt: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : null,
  };
}

test('pipe: a platform run sends the context after the prompt, under its own heading, or alone', () => {
  const prompted = platformPromptOf({ VERIFICATION_PROMPT: 'Focus on the checkout', VERIFICATION_CONTEXT: CONTEXT });
  assert.equal(prompted.prompt, `Focus on the checkout\n\nAbout the environment under test:\n${CONTEXT}\n`);
  assert.match(prompted.args, /^verify run web .* --prompt-file \.ironbee\/prompt\.txt/m);

  const alone = platformPromptOf({ VERIFICATION_CONTEXT: CONTEXT });
  assert.equal(alone.prompt, `About the environment under test:\n${CONTEXT}\n`);
});

test('pipe: an empty context sends a platform run\'s prompt as before, and no prompt without one', () => {
  for (const context of ['', ' \n ']) {
    const prompted = platformPromptOf({ VERIFICATION_PROMPT: '  Focus on the checkout\n', VERIFICATION_CONTEXT: context });
    assert.equal(prompted.prompt, '  Focus on the checkout\n\n');

    const none = platformPromptOf({ VERIFICATION_CONTEXT: context });
    assert.equal(none.prompt, null);
    assert.match(none.args, /^verify run web /m);
    assert.doesNotMatch(none.args, /--prompt-file/);
  }
});

// The platform would refuse the text at create: the run stops before the CLI,
// naming the context.
test('pipe: a prompt and context over the platform\'s cap stop the run before the CLI', () => {
  const run = platformPromptOf({ VERIFICATION_PROMPT: 'p'.repeat(3500), VERIFICATION_CONTEXT: CONTEXT.repeat(10) });
  assert.equal(run.result.status, 1);
  assert.match(run.result.stdout, /ERROR:\x1b\[0m the prompt and VERIFICATION_CONTEXT together come to \d+ characters, and the platform takes at most 4000: shorten either/);
  assert.equal(run.args, '');
  assert.equal(run.prompt, null);
});

// ─── An application that dies while starting ─────────────────────────────────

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

/** A platform push on a tunnel target whose start command is `start`, the CLI waiting `seconds`. */
function tunnelPipe(start, seconds) {
  const cli = waitingIronbee(seconds);
  const port = closedPort();
  const dir = gitRepo();
  const started = Date.now();
  const result = runPipe(dir, {
    PATH: [cli.bin, stubBin(), process.env.PATH].join(path.delimiter),
    VERIFICATION_MODE: 'platform',
    IRONBEE_API_KEY: 'ib-key',
    APP_START_COMMAND: start,
    APP_PORT: String(port),
  });
  return {
    result,
    port,
    seconds: (Date.now() - started) / 1000,
    job: fs.readFileSync(path.join(dir, '.ironbee', 'artifacts', 'job.json'), 'utf8'),
    notes: cli.notes(),
  };
}

test('pipe: an application that exits with an error before its port opens ends the run, its log in the step log', () => {
  const run = tunnelPipe('sleep 1; echo "Error: Cannot find module \'express\'"; exit 1', 60);
  assert.equal(run.result.status, 1, run.result.stdout + run.result.stderr);
  assert.ok(run.seconds < 30, `took ${String(run.seconds)}s`);
  const why = `the application exited with status 1 before port ${String(run.port)} accepted a connection, so the run stopped waiting for it`;
  assert.ok(run.result.stdout.includes(`ERROR:\x1b[0m ${why}. The last lines of its log (app.log):\nError: Cannot find module 'express'\n`), run.result.stdout);
  assert.deepEqual(JSON.parse(run.job), { error: { message: why } });
  // The pipe's own read of it, and the gate.
  assert.ok(run.result.stdout.includes(`verification did not produce a job — ${why}`), run.result.stdout);
  assert.match(run.result.stdout, /verification did not pass \(exit 2\)/);
  assert.equal(run.notes, 'signalled\n');
});

test('pipe: a start command that hands the application off leaves the wait to the CLI', () => {
  const run = tunnelPipe('echo "Container shop-web-1  Started"', 2);
  assert.equal(run.result.status, 0, run.result.stdout + run.result.stderr);
  assert.doesNotMatch(run.result.stdout, /the application exited/);
  assert.equal(run.notes, '');
  assert.equal(JSON.parse(run.job).id, 'j1');
});
