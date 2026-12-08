'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildReverifyPrompt,
  PROMPT_MAX_CHARS,
  MIN_SUMMARY_CHARS,
} = require('../scripts/build-reverify-prompt.js');
const { CONTEXT_HEADER, platformLength } = require('../scripts/build-verify-prompt.js');

// What this prevents, from a real run: the fix was correct and the rebuilt
// container was serving it, and the re-verification failed anyway — it read the
// repository at the bound commit, which does not contain the fixes, found the
// original bug in the source, and quoted the unfixed line in its verdict.

test('reverify: with no fixes to report, the caller keeps their own prompt', () => {
  assert.equal(buildReverifyPrompt({ userPrompt: 'test the checkout', fixSummary: '' }), 'test the checkout');
  assert.equal(buildReverifyPrompt({ userPrompt: 'test the checkout' }), 'test the checkout');
  assert.equal(buildReverifyPrompt({ userPrompt: '', fixSummary: '   ' }), '');
});

test('reverify: the note says the repository is stale, and carries the account of the fixes', () => {
  const prompt = buildReverifyPrompt({
    userPrompt: 'test the checkout',
    fixSummary: 'Rounded both sides of the discount check and compared with a tolerance.',
  });

  assert.match(prompt, /^test the checkout/);
  assert.match(prompt, /NOT pushed/);
  assert.match(prompt, /Rounded both sides of the discount check/);
});

// The caller's prompt was accepted by the first verification. Clipping it here
// would make the second run answer a narrower question than the one it repeats,
// and nothing in the report would explain the difference.
test('reverify: the note is dropped rather than the caller being clipped', () => {
  const userPrompt = 'u'.repeat(PROMPT_MAX_CHARS - 50);

  const prompt = buildReverifyPrompt({ userPrompt, fixSummary: 'Fixed the discount check.' });

  assert.equal(prompt, userPrompt);
});

test('reverify: a summary too clipped to say anything is dropped whole', () => {
  // Sized so the budget left after the caller's prompt and the header lands
  // under the floor a note has to clear, whatever the header's exact length.
  const userPrompt = 'u'.repeat(PROMPT_MAX_CHARS - MIN_SUMMARY_CHARS);

  const prompt = buildReverifyPrompt({ userPrompt, fixSummary: 's'.repeat(2000) });

  assert.equal(prompt, userPrompt);
  assert.equal(prompt.includes('NOT pushed'), false);
});

// Overshooting the API's cap is a 400 at create time, which loses the
// re-verification altogether rather than degrading it.
test('reverify: the result never exceeds the prompt cap', () => {
  for (const userLength of [0, 100, 1000, 3000]) {
    const prompt = buildReverifyPrompt({
      userPrompt: 'u'.repeat(userLength),
      fixSummary: 'line of fix detail\n'.repeat(1000),
    });
    assert.ok(
      prompt.length <= PROMPT_MAX_CHARS,
      `user ${String(userLength)} produced ${String(prompt.length)} chars`,
    );
  }
});

test('reverify: a clipped note says it was clipped, and ends on a line', () => {
  const prompt = buildReverifyPrompt({
    userPrompt: '',
    fixSummary: 'a fix line that is long enough to matter\n'.repeat(500),
  });

  assert.match(prompt, /\[…truncated\]$/);
  assert.equal(prompt.includes('NOT pushed'), true);
});

// The re-verification repeats the first verification's question in its
// environment: the context goes with it, after the prompt, before the note.
test('reverify: the context is carried as the first verification sent it, the note after it', () => {
  const userContext = 'Sign in as demo@example.com; payments are off here.';
  const prompt = buildReverifyPrompt({
    userPrompt: 'test the checkout',
    userContext,
    fixSummary: 'Fixed the discount check.',
  });

  assert.match(prompt, new RegExp(`^test the checkout\\n\\n${CONTEXT_HEADER}\\n${userContext}\\n\\nFixes have already been applied`));
  assert.match(prompt, /Fixed the discount check\.$/);
  assert.equal(
    buildReverifyPrompt({ userPrompt: '', userContext, fixSummary: '' }),
    `${CONTEXT_HEADER}\n${userContext}`,
  );
});

test('reverify: the context keeps its full length, and the note takes what is left', () => {
  const userContext = 'c'.repeat(PROMPT_MAX_CHARS - 100);

  const prompt = buildReverifyPrompt({ userPrompt: 'test the checkout', userContext, fixSummary: 's'.repeat(2000) });

  assert.equal(prompt, `test the checkout\n\n${CONTEXT_HEADER}\n${userContext}`);
});

test('reverify: an empty context changes nothing', () => {
  for (const userContext of ['', undefined, '  \n']) {
    const args = { userPrompt: 'test the checkout', fixSummary: 'Fixed the discount check.' };
    assert.equal(buildReverifyPrompt({ ...args, userContext }), buildReverifyPrompt(args));
    assert.equal(buildReverifyPrompt({ userPrompt: 'test the checkout', userContext }), 'test the checkout');
  }
});

// The platform counts line ends as LF, so CR characters take no room from the
// fix note.
test('reverify: the caller text is counted as the platform counts it', () => {
  // Counted with its CR characters, this leaves the note less than its floor.
  const userContext = 'a line of the context\r\n'.repeat(145);

  const prompt = buildReverifyPrompt({ userPrompt: '', userContext, fixSummary: 'Fixed the discount check.' });

  assert.match(prompt, /NOT pushed/);
  assert.match(prompt, /Fixed the discount check\.$/);
  assert.ok(platformLength(prompt) <= PROMPT_MAX_CHARS);
});

test('reverify: the fix note is measured as the platform measures it', () => {
  // Counted with its CR characters, this note would be clipped.
  const fixSummary = 'a line of the fix\r\n'.repeat(190);

  const prompt = buildReverifyPrompt({ userPrompt: '', fixSummary });

  assert.doesNotMatch(prompt, /truncated/);
  assert.match(prompt, /a line of the fix$/);
  assert.ok(platformLength(prompt) <= PROMPT_MAX_CHARS);
});
