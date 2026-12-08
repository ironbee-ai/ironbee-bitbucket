'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { buildVerifyPrompt, overCap, CONTEXT_HEADER, PROMPT_MAX_CHARS } = require('../scripts/build-verify-prompt.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'build-verify-prompt.js');
const CONTEXT = 'Sign in as demo@example.com with the password in the login hint.\nPayments are switched off in this environment.';

test('verify prompt: the context comes after the prompt, under its own header', () => {
  assert.equal(
    buildVerifyPrompt({ userPrompt: 'check the coupon flow', userContext: CONTEXT }),
    `check the coupon flow\n\n${CONTEXT_HEADER}\n${CONTEXT}`,
  );
});

test('verify prompt: with no prompt the context is sent alone', () => {
  for (const userPrompt of ['', undefined, '  \n']) {
    assert.equal(buildVerifyPrompt({ userPrompt, userContext: CONTEXT }), `${CONTEXT_HEADER}\n${CONTEXT}`);
  }
});

// A run that sets no context sends what it sent before the input existed, to
// the character: the prompt is not even trimmed.
test('verify prompt: an empty context leaves the prompt exactly as given', () => {
  for (const userContext of ['', undefined, null, ' \n\t']) {
    assert.equal(buildVerifyPrompt({ userPrompt: '  check the cart\n', userContext }), '  check the cart\n');
    assert.equal(buildVerifyPrompt({ userPrompt: '', userContext }), '');
    assert.equal(buildVerifyPrompt({ userContext }), '');
  }
});

test('verify prompt: the context is trimmed, its inner lines kept', () => {
  assert.equal(
    buildVerifyPrompt({ userPrompt: 'check the cart', userContext: `\n${CONTEXT}\n\n` }),
    `check the cart\n\n${CONTEXT_HEADER}\n${CONTEXT}`,
  );
});

// The platform refuses a prompt over its cap at create. A context that takes
// the text over it is refused here, naming the context; a prompt alone is left
// to the platform, as it always was.
test('verify prompt: a context that takes the text over the cap is refused, naming it', () => {
  const prompt = 'p'.repeat(3000);
  const context = 'c'.repeat(1000);
  const text = buildVerifyPrompt({ userPrompt: prompt, userContext: context });

  assert.equal(
    overCap(text, context),
    `the prompt and VERIFICATION_CONTEXT together come to ${String(text.length)} characters, and the platform takes at most ${String(PROMPT_MAX_CHARS)}: shorten either`,
  );
  const fits = 'c'.repeat(PROMPT_MAX_CHARS - CONTEXT_HEADER.length - 1);
  assert.equal(overCap(buildVerifyPrompt({ userContext: fits }), fits), null);
  assert.notEqual(overCap(buildVerifyPrompt({ userContext: `${fits}c` }), `${fits}c`), null);
});

test('verify prompt: the cap counts line ends as the platform does', () => {
  const lines = 'a line\r\n'.repeat(520);
  const text = buildVerifyPrompt({ userPrompt: 'check the cart', userContext: lines });
  assert.ok(text.length > PROMPT_MAX_CHARS);
  assert.equal(overCap(text, lines), null);
});

test('verify prompt: a prompt alone is never judged here, however long', () => {
  const prompt = 'p'.repeat(PROMPT_MAX_CHARS + 500);
  for (const userContext of ['', undefined, '  ']) {
    assert.equal(overCap(buildVerifyPrompt({ userPrompt: prompt, userContext }), userContext), null);
  }
});

/** The script run as the step runs it, on a file that may already exist. */
function run(env, existing) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-prompt-'));
  const out = path.join(dir, 'prompt.txt');
  if (existing !== undefined) {
    fs.writeFileSync(out, existing);
  }
  const result = spawnSync(process.execPath, [SCRIPT, out], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
  return { result, file: fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null };
}

function written(env, existing) {
  const { result, file } = run(env, existing);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return file;
}

test('verify prompt: the file is the text and a newline, as printf wrote the prompt before', () => {
  assert.equal(written({ USER_PROMPT: 'check the cart' }), 'check the cart\n');
  assert.equal(
    written({ USER_PROMPT: 'check the cart', USER_CONTEXT: CONTEXT }),
    `check the cart\n\n${CONTEXT_HEADER}\n${CONTEXT}\n`,
  );
  assert.equal(written({ USER_CONTEXT: CONTEXT }), `${CONTEXT_HEADER}\n${CONTEXT}\n`);
});

test('verify prompt: nothing to send leaves no file, a stale one removed', () => {
  assert.equal(written({}), null);
  assert.equal(written({ USER_PROMPT: '', USER_CONTEXT: '' }, 'left by an earlier run\n'), null);
});

test('verify prompt: over the cap, the step is told why and gets no file', () => {
  const { result, file } = run({ USER_PROMPT: 'p'.repeat(3500), USER_CONTEXT: 'c'.repeat(600) }, 'left by an earlier run\n');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^\x1b\[31;1mERROR:\x1b\[0m the prompt and VERIFICATION_CONTEXT together come to \d+ characters, and the platform takes at most 4000: shorten either$/m);
  assert.equal(file, null);

  // A prompt alone goes as it did, whatever its length.
  const long = 'p'.repeat(PROMPT_MAX_CHARS + 500);
  assert.equal(written({ USER_PROMPT: long }), `${long}\n`);
});
