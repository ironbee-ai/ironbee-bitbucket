'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  readExitStatus,
  stateOf,
  tailOf,
  readLogEnd,
  reportOf,
  watch,
  parseArgs,
  EXIT_FILE,
  LOG_FILE,
  TAIL_LINES,
  MESSAGE_LIMIT,
  EXIT_GRACE_MS,
} = require('../scripts/watch-app.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'watch-app.js');

// The application this action started is watched while the CLI waits for its
// port. What these pin: only an error status with the port still closed ends the
// wait, a status of 0 is a hand-off, an open port ends the watching, and the
// command's own output and exit status pass through untouched.

test('state: an open port is up, whatever the status says', () => {
  assert.equal(stateOf({ status: null, portOpen: true }), 'up');
  assert.equal(stateOf({ status: 1, portOpen: true }), 'up');
  assert.equal(stateOf({ status: 0, portOpen: true }), 'up');
});

test('state: a closed port is starting while the start command runs, a hand-off after 0, dead after anything else', () => {
  assert.equal(stateOf({ status: null, portOpen: false }), 'starting');
  assert.equal(stateOf({ status: 0, portOpen: false }), 'handed-off');
  assert.equal(stateOf({ status: 1, portOpen: false }), 'dead');
  assert.equal(stateOf({ status: 127, portOpen: false }), 'dead');
  assert.equal(stateOf({ status: 137, portOpen: false }), 'dead');
});

test('exit status: only a whole number counts; a missing or half-written file is none yet', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-status-'));
  const file = path.join(dir, 'app.exit');
  assert.equal(readExitStatus(file), null);
  for (const [text, expected] of [['', null], ['\n', null], ['3\n', 3], ['0', 0], [' 1 \n', 1], ['x', null], ['-1', null]]) {
    fs.writeFileSync(file, text);
    assert.equal(readExitStatus(file), expected, JSON.stringify(text));
  }
});

test('tail: the last lines, no more than the cap, blank ends dropped and colours stripped', () => {
  const lines = Array.from({ length: TAIL_LINES + 20 }, (_, at) => `line ${String(at)}`);
  const tail = tailOf(`${lines.join('\n')}\n\n`, 100000).split('\n');
  assert.equal(tail.length, TAIL_LINES);
  assert.equal(tail[0], 'line 20');
  assert.equal(tail[tail.length - 1], `line ${String(TAIL_LINES + 19)}`);
  assert.equal(tailOf('a\r\n\x1b[31mError: boom\x1b[0m\rnext\n', 1000), 'a\nError: boom\nnext');
  assert.equal(tailOf('', 1000), '');
  assert.equal(tailOf('\n\n', 1000), '');
});

test('tail: cut from its start to fit, so the last line stays', () => {
  assert.equal(tailOf('first\nsecond\nthird', 12), 'second\nthird');
  assert.equal(tailOf('first\nsecond\nthird', 5), 'third');
  // One line longer than the room keeps its end.
  assert.equal(tailOf(`${'x'.repeat(50)}END`, 10), `…${'x'.repeat(6)}END`);
});

test('log end: the last bytes from a whole line on, and null when there is no log', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-end-'));
  const file = path.join(dir, 'app.log');
  assert.equal(readLogEnd(file), null);
  fs.writeFileSync(file, 'short\n');
  assert.equal(readLogEnd(file), 'short\n');
  fs.writeFileSync(file, `${'a'.repeat(70 * 1024)}\nlast line\n`);
  assert.equal(readLogEnd(file), 'last line\n');
});

test('report: why, then the end of the log, within the annotation\'s room', () => {
  assert.equal(
    reportOf({ status: 1, port: 3000, log: 'npm ERR! missing script: start\n' }),
    'the application exited with status 1 before port 3000 accepted a connection, so the run stopped waiting for it. '
      + 'The last lines of its log (app.log):\nnpm ERR! missing script: start',
  );
  assert.match(reportOf({ status: 2, port: 8080, log: '' }), /status 2 before port 8080 .*\. Its log \(app\.log\) is empty\.$/);
  assert.match(reportOf({ status: 2, port: 8080, log: null }), /\. Its log \(app\.log\) could not be read\.$/);
  const long = reportOf({ status: 1, port: 3000, log: Array.from({ length: 200 }, () => 'y'.repeat(120)).join('\n') });
  assert.ok(long.length <= MESSAGE_LIMIT, String(long.length));
});

/** A clock that moves `step` ms on each wait. */
function clock(step) {
  let at = 0;
  return { now: () => at, wait: async () => { at += step; } };
}

test('watch: looks until up or handed off, or until the command has ended', async () => {
  for (const last of ['up', 'handed-off']) {
    const states = ['starting', 'starting', last];
    const time = clock(1000);
    assert.equal(await watch({ look: async () => states.shift(), stopped: () => false, ...time }), last);
    assert.equal(time.now(), 2000);
  }

  let ended = false;
  const stopped = await watch({ look: async () => { ended = true; return 'starting'; }, stopped: () => ended, ...clock(1000) });
  assert.equal(stopped, 'stopped');
});

test('watch: dead only once the port has stayed closed for the grace after the exit', async () => {
  const time = clock(1000);
  let looks = 0;
  const state = await watch({ look: async () => { looks += 1; return looks < 3 ? 'starting' : 'dead'; }, stopped: () => false, ...time });
  assert.equal(state, 'dead');
  // First seen dead at 2000, and again at 2000 + the grace.
  assert.equal(time.now(), 2000 + EXIT_GRACE_MS);

  // The port opening inside the grace is the application, up.
  const opening = ['dead', 'dead', 'up'];
  assert.equal(await watch({ look: async () => opening.shift(), stopped: () => false, ...clock(1000) }), 'up');

  // A look that is not dead starts the grace over.
  const broken = clock(1000);
  const looksBroken = ['dead', 'dead', 'starting', 'dead'];
  assert.equal(await watch({ look: async () => looksBroken.shift() || 'dead', stopped: () => false, ...broken }), 'dead');
  assert.equal(broken.now(), 3000 + EXIT_GRACE_MS);
});

test('arguments: the flags before --, the command after; a port that is not one is none', () => {
  assert.deepEqual(parseArgs(['--port', '3000', '--output', 'o.txt', '--', 'ironbee', 'verify', 'run', '--port', '3000']), {
    port: 3000, output: 'o.txt', command: ['ironbee', 'verify', 'run', '--port', '3000'],
  });
  for (const port of ['', '0', '65536', 'abc', '30 00', '-1']) {
    assert.equal(parseArgs(['--port', port, '--output', 'o', '--', 'x']).port, null, port);
  }
  assert.deepEqual(parseArgs(['--output', 'o']).command, []);
});

// ─── The script, run ─────────────────────────────────────────────────────────

/** The script in a fresh working directory, with `files` written under it first. */
function run(args, files = {}, onStart = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-app-'));
  fs.mkdirSync(path.join(dir, '.ironbee', 'artifacts'), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: dir, env: { PATH: process.env.PATH } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    onStart(dir);
    child.on('close', (code) => {
      const out = path.join(dir, 'out.txt');
      resolve({ code, stdout, stderr, dir, output: fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null });
    });
  });
}

/** A loopback port nothing listens on. */
function closedPort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const node = (source) => [process.execPath, '-e', source];

test('script: with no port the command just runs, its stdout in the file and its status passed on', async () => {
  const result = await run(['--output', 'out.txt', '--', ...node('console.log("{\\"id\\":\\"j\\"}"); console.error("on stderr"); process.exit(7)')]);
  assert.equal(result.code, 7);
  assert.equal(result.output, '{"id":"j"}\n');
  assert.match(result.stderr, /on stderr/);
  assert.equal(result.stdout, '');
});

test('script: a command killed by a signal reads as the shell reads it', async () => {
  const result = await run(['--output', 'out.txt', '--', ...node('process.kill(process.pid, "SIGKILL")')]);
  assert.equal(result.code, 137);
});

test('script: a command that is not there is 127, as in the shell', async () => {
  const result = await run(['--output', 'out.txt', '--', 'no-such-command-for-watch-app']);
  assert.equal(result.code, 127);
  assert.match(result.stderr, /no-such-command-for-watch-app/);
});

test('script: an application dead before its port opened stops the command, says why, and stands in its output', async () => {
  const port = await closedPort();
  const result = await run(
    ['--port', String(port), '--output', 'out.txt', '--',
      ...node('process.on("SIGTERM", () => process.exit(2)); setTimeout(() => {}, 30000)')],
    { [LOG_FILE]: 'Error: listen EADDRINUSE\n' },
    (dir) => setTimeout(() => fs.writeFileSync(path.join(dir, EXIT_FILE), '1\n'), 500),
  );
  assert.equal(result.code, 2);
  assert.equal(result.stdout,
    `\x1b[31;1mERROR:\x1b[0m the application exited with status 1 before port ${String(port)} accepted a connection, so the run stopped waiting for it. `
    + 'The last lines of its log (app.log):\nError: listen EADDRINUSE\n');
  assert.deepEqual(JSON.parse(result.output), {
    error: { message: `the application exited with status 1 before port ${String(port)} accepted a connection, so the run stopped waiting for it` },
  });
});

// Stopped with a job already made, the CLI answers with that job: it is kept.
test('script: what the stopped command printed is kept', async () => {
  const port = await closedPort();
  const result = await run(
    ['--port', String(port), '--output', 'out.txt', '--',
      ...node('process.on("SIGTERM", () => { console.log("{\\"id\\":\\"j\\",\\"status\\":\\"cancelled\\"}"); process.exit(2); }); setTimeout(() => {}, 30000)')],
    {},
    (dir) => setTimeout(() => fs.writeFileSync(path.join(dir, EXIT_FILE), '1\n'), 500),
  );
  assert.equal(result.code, 2);
  assert.equal(result.output, '{"id":"j","status":"cancelled"}\n');
});

// What the command started can open the port just after the command ended.
test('script: a port that opens within the grace after an error exit is the application, up', async () => {
  const port = await closedPort();
  const server = net.createServer((socket) => socket.destroy());
  const result = await run(
    ['--port', String(port), '--output', 'out.txt', '--',
      ...node('process.on("SIGTERM", () => { console.log("signalled"); process.exit(2); }); setTimeout(() => console.log("{\\"id\\":\\"j\\"}"), 4000)')],
    { [EXIT_FILE]: '1\n' },
    () => setTimeout(() => server.listen(port, '127.0.0.1'), 2000),
  );
  server.close();
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.output, '{"id":"j"}\n');
});

test('script: a hand-off is waited for, and the command ends on its own', async () => {
  const port = await closedPort();
  const result = await run(
    ['--port', String(port), '--output', 'out.txt', '--',
      ...node('process.on("SIGTERM", () => { console.log("signalled"); process.exit(2); }); setTimeout(() => console.log("{\\"id\\":\\"j\\"}"), 1500)')],
    { [EXIT_FILE]: '0\n' },
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.output, '{"id":"j"}\n');
});

// Past its first connection the CLI's own wait decides, and an application that
// dies mid-run is the verification's to report.
test('script: an open port ends the watching, and a later exit does not stop the command', async () => {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const result = await run(
    ['--port', String(port), '--output', 'out.txt', '--',
      ...node('process.on("SIGTERM", () => { console.log("signalled"); process.exit(2); }); setTimeout(() => console.log("{\\"id\\":\\"j\\"}"), 2500)')],
    {},
    (dir) => setTimeout(() => {
      server.close();
      fs.writeFileSync(path.join(dir, EXIT_FILE), '1\n');
    }, 1000),
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.output, '{"id":"j"}\n');
});

test('script: a run that names no command is refused', async () => {
  const result = await run(['--port', '3000', '--output', 'out.txt']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /usage/);
});
