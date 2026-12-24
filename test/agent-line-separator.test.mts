import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { runAgent } from '../src/worker/agents.mts';
import { fakeClaude, fakeClaudeForPi, type Step, text, toolUse } from './fake-claude.mts';

const SEPARATORS = [
  { separator: '\u2028', name: 'U+2028 line separator' },
  { separator: '\u2029', name: 'U+2029 paragraph separator' },
];

async function pi(t: TestContext, steps: Step[]) {
  const fake = await fakeClaudeForPi(steps);
  t.onTestFinished(fake.close);
  return fake;
}

async function claudePrintingResult(t: TestContext, reply: string) {
  const fake = await fakeClaude([]);
  t.onTestFinished(fake.close);
  const { recorder, request } = fake;
  const bin = join(request.cwd, 'bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'claude'),
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: ${reply},
  modelUsage: {},
}));
`,
    { mode: 0o755 },
  );
  const runtime = { env: { ...request.runtime.env, PATH: `${bin}:${process.env.PATH}` } };
  return { recorder, request: { ...request, runtime } };
}

test.for(SEPARATORS)(
  'a pi agent that prints a file with a $name finishes its work and gives its reply',
  async ({ separator }, t) => {
    const { recorder, request } = await pi(t, [
      toolUse('bash', { command: 'cat copy.txt' }),
      text('commit: fix: it'),
    ]);
    await writeFile(join(request.cwd, 'copy.txt'), `first${separator}second\n`);
    const result = await runAgent(recorder, request);
    expect(result.text).toBe('commit: fix: it');
  },
);

test.for(SEPARATORS)(
  'a pi agent that gets an issue text with a $name finishes its work and gives its reply',
  async ({ separator }, t) => {
    const { recorder, request } = await pi(t, [text('commit: fix: it')]);
    const result = await runAgent(recorder, { ...request, prompt: `first${separator}second` });
    expect(result.text).toBe('commit: fix: it');
  },
);

test.for(SEPARATORS)(
  'a pi agent that replies with a $name gives the worker its full reply',
  async ({ separator }, t) => {
    const reply = `first${separator}second\ncommit: fix: it`;
    const { recorder, request } = await pi(t, [text(reply)]);
    const result = await runAgent(recorder, request);
    expect(result.text).toBe(reply);
  },
);

test('an agent that prints a long record with no line feed, split over several chunks inside multi-byte characters, gives the worker its full reply', async (t) => {
  const { recorder, request } = await claudePrintingResult(t, `'€'.repeat(200_000)`);
  const result = await runAgent(recorder, request);
  expect(result.text).toBe('€'.repeat(200_000));
});
