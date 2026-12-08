#!/usr/bin/env node

// The text a platform verification runs with: the caller's prompt, which says
// what to check, and `VERIFICATION_CONTEXT`, which says what the environment
// under test is like (how to sign in, what is switched off). Every run keeps
// the second, whatever its prompt.

'use strict';

const fs = require('fs');
const annotations = require('./annotations.js');

/**
 * The API's cap on a job prompt. Mirrored rather than imported — this
 * repository has no dependencies — and deliberately conservative: overshooting
 * it is a 400 at create time, which loses the verification rather than
 * degrading it.
 */
const PROMPT_MAX_CHARS = 4000;

/** Sets the context apart from what to check. */
const CONTEXT_HEADER = 'About the environment under test:';

/**
 * The prompt, then the context under its header. Without a context the prompt
 * comes back exactly as given, so a run that sets none sends what it always did.
 */
function buildVerifyPrompt({ userPrompt, userContext }) {
  const prompt = userPrompt == null ? '' : String(userPrompt);
  const context = userContext == null ? '' : String(userContext).trim();
  if (context.length === 0) {
    return prompt;
  }
  const head = prompt.trim();
  return `${head}${head.length > 0 ? '\n\n' : ''}${CONTEXT_HEADER}\n${context}`;
}

/** A text's length as the platform counts it, its line ends as LF. */
function platformLength(text) {
  return String(text).replace(/\r\n/g, '\n').length;
}

/**
 * Why the text cannot be sent, or null. Only a text with a context is judged:
 * the prompt alone goes to the platform as it always did.
 */
function overCap(text, userContext) {
  if (String(userContext == null ? '' : userContext).trim().length === 0) {
    return null;
  }
  const length = platformLength(text);
  if (length <= PROMPT_MAX_CHARS) {
    return null;
  }
  return `the prompt and VERIFICATION_CONTEXT together come to ${String(length)} characters, `
    + `and the platform takes at most ${String(PROMPT_MAX_CHARS)}: shorten either`;
}

function main() {
  const [, , outPath] = process.argv;
  const text = buildVerifyPrompt({
    userPrompt: process.env.USER_PROMPT,
    userContext: process.env.USER_CONTEXT,
  });
  // Nothing to send, or what the platform would refuse, leaves no file, a
  // stale one included.
  fs.rmSync(outPath, { force: true });
  const refusal = overCap(text, process.env.USER_CONTEXT);
  if (refusal !== null) {
    annotations.error(refusal);
    process.exitCode = 1;
    return;
  }
  if (text.length > 0) {
    fs.writeFileSync(outPath, `${text}\n`);
  }
}

module.exports = { buildVerifyPrompt, overCap, platformLength, CONTEXT_HEADER, PROMPT_MAX_CHARS };

if (require.main === module) {
  main();
}
