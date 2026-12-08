#!/usr/bin/env node

// Runs the verification command while it waits for the application this action
// started, and ends that wait once the application is gone with its port closed.
//
// The start command's shell writes its exit status to .ironbee/app.exit. A
// non-zero status before the port accepts a connection is an application that
// died while starting, so the command is stopped and the end of app.log printed
// instead of waiting out app_wait_seconds. A status of 0 is a start command that
// handed the application off (docker compose up -d, a process manager), so the
// wait goes on as before. Watching ends at the port's first connection.
//
//   node watch-app.js --port <port> --output <file> -- <command> [args...]

'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const { spawn } = require('child_process');
const annotations = require('./annotations.js');

const EXIT_FILE = '.ironbee/app.exit';
const LOG_FILE = '.ironbee/artifacts/app.log';
const TAIL_LINES = 80;
// The action's bound, where GitHub's runner keeps an error's first 4096
// characters: the end of app.log is the part that says why, so the tail is cut
// from its start to fit.
const MESSAGE_LIMIT = 4000;
const LOG_READ_BYTES = 64 * 1024;
const POLL_MS = 1000;
const PROBE_TIMEOUT_MS = 1000;
// What the command started can still open the port just after the command
// itself ended (a container's published port, a bridge to it), so an exit
// counts once every look for this long, from the first to see it, found the
// port closed.
const EXIT_GRACE_MS = 5000;

// Colour and cursor sequences, which an annotation shows as text.
const ANSI_SEQUENCE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** The status the start command's shell wrote, or null while it has written none. */
function readExitStatus(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
  return /^\d+$/.test(text) ? Number(text) : null;
}

/**
 * One look at the application: `up` once the port accepts a connection,
 * `handed-off` when the start command ended with 0, `dead` when it ended with
 * any other status, and `starting` while it runs.
 */
function stateOf({ status, portOpen }) {
  if (portOpen) {
    return 'up';
  }
  if (status === null || status === undefined) {
    return 'starting';
  }
  return status === 0 ? 'handed-off' : 'dead';
}

/** The last lines of `text`, at most `TAIL_LINES` of them and `limit` characters. */
function tailOf(text, limit) {
  const lines = String(text == null ? '' : text).replace(ANSI_SEQUENCE, '').split(/\r\n|\r|\n/);
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop();
  }
  const kept = [];
  let length = 0;
  for (let at = lines.length - 1; at >= 0 && kept.length < TAIL_LINES; at -= 1) {
    const cost = lines[at].length + (kept.length > 0 ? 1 : 0);
    if (length + cost > limit) {
      if (kept.length === 0 && limit > 1) {
        kept.push(`…${lines[at].slice(lines[at].length - (limit - 1))}`);
      }
      break;
    }
    kept.unshift(lines[at]);
    length += cost;
  }
  return kept.join('\n');
}

/** The end of the log file, from its first whole line, or null when it cannot be read. */
function readLogEnd(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - LOG_READ_BYTES);
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/** Why the wait ended, in one line. */
function deathMessage({ status, port }) {
  return `the application exited with status ${String(status)} before port ${String(port)} `
    + 'accepted a connection, so the run stopped waiting for it';
}

/** The error the job log shows: why, and the end of app.log. */
function reportOf({ status, port, log }) {
  const head = deathMessage({ status, port });
  if (log === null) {
    return `${head}. Its log (app.log) could not be read.`;
  }
  const intro = `${head}. The last lines of its log (app.log):\n`;
  const tail = tailOf(log, MESSAGE_LIMIT - intro.length);
  return tail === '' ? `${head}. Its log (app.log) is empty.` : `${intro}${tail}`;
}

function accepts(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Whether the port accepts a connection on either loopback, as the CLI dials it. */
async function portOpen(port) {
  return (await accepts('127.0.0.1', port)) || (await accepts('::1', port));
}

function sleep(ms) {
  // Unref'd: once the command has ended nothing here should keep the process up.
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/**
 * Looks every `intervalMs` until a look says `up` or `handed-off`, or looks
 * have said `dead` without a break for `graceMs`, or until `stopped()` says the
 * command has ended; resolves what it saw last.
 */
async function watch({ look, stopped, intervalMs = POLL_MS, graceMs = EXIT_GRACE_MS, wait = sleep, now = () => performance.now() }) {
  let deadSince = null;
  for (;;) {
    if (stopped()) {
      return 'stopped';
    }
    const state = await look();
    if (state === 'dead') {
      deadSince = deadSince === null ? now() : deadSince;
      if (now() - deadSince >= graceMs) {
        return state;
      }
    } else if (state === 'starting') {
      deadSince = null;
    } else {
      return state;
    }
    await wait(intervalMs);
  }
}

/** The flags and the command after `--`; a port that is not one reads as none. */
function parseArgs(argv) {
  const split = argv.indexOf('--');
  const own = split === -1 ? argv : argv.slice(0, split);
  const flag = (name) => {
    const at = own.indexOf(name);
    return at === -1 || at === own.length - 1 ? '' : own[at + 1];
  };
  const port = flag('--port').trim();
  return {
    port: /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535 ? Number(port) : null,
    output: flag('--output'),
    command: split === -1 ? [] : argv.slice(split + 1),
  };
}

function main(argv) {
  const { port, output, command } = parseArgs(argv);
  if (command.length === 0 || output === '') {
    console.error('usage: watch-app.js --port <port> --output <file> -- <command> [args...]');
    process.exitCode = 2;
    return;
  }

  // The command's stdout goes to the file, as `> file` would send it.
  const out = fs.openSync(output, 'w');
  const child = spawn(command[0], command.slice(1), { stdio: ['inherit', out, 'inherit'] });
  fs.closeSync(out);
  let running = true;
  let died = null;

  // The command alone decides when it ends: a cancelled job signals the whole
  // group, and a copy forwarded from here would be a second signal, which the
  // CLI reads as "stop now" and so skips cancelling its job.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {});
  }

  child.once('error', (err) => {
    running = false;
    console.error(`${command[0]}: ${err.message}`);
    process.exitCode = err.code === 'ENOENT' ? 127 : 126;
  });
  child.once('exit', (code, signal) => {
    running = false;
    process.exitCode = code !== null ? code : 128 + (os.constants.signals[signal] || 0);
    // Stopped before it wrote anything: the reason stands where the CLI's own
    // failure would, so the outputs and the report say it too.
    try {
      if (died !== null && fs.statSync(output).size === 0) {
        fs.writeFileSync(output, `${JSON.stringify({ error: { message: deathMessage(died) } })}\n`);
      }
    } catch (err) {
      console.error(`watch-app: ${err.message}`);
    }
  });

  if (port === null) {
    return;
  }
  // Never fatal: this process has to outlive the command to hand back its status.
  let status = null;
  watch({
    look: async () => {
      status = readExitStatus(EXIT_FILE);
      return stateOf({ status, portOpen: await portOpen(port) });
    },
    stopped: () => !running,
  }).then((state) => {
    // A command that already ended has had its own say.
    if (state !== 'dead' || !running) {
      return;
    }
    died = { status, port };
    annotations.error(reportOf({ ...died, log: readLogEnd(LOG_FILE) }));
    child.kill('SIGTERM');
  }).catch((err) => {
    console.error(`watch-app: stopped watching the application: ${err.message}`);
  });
}

module.exports = {
  readExitStatus,
  stateOf,
  tailOf,
  readLogEnd,
  deathMessage,
  reportOf,
  portOpen,
  watch,
  parseArgs,
  EXIT_FILE,
  LOG_FILE,
  TAIL_LINES,
  MESSAGE_LIMIT,
  EXIT_GRACE_MS,
};

if (require.main === module) {
  main(process.argv.slice(2));
}
