import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { run } from '../src/shared/exec.mts';
import { HAND_OVER } from '../src/worker/hand-over-comments.mts';
import { repository } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));
const SKILL = fileURLToPath(new URL('../skills/answer-hand-over/SKILL.md', import.meta.url));

const GUIDANCE = "Use the user's option A.\nKeep 100% of the rows.";

const COMMENT = {
  user: { login: 'maintainer' },
  body: `${HAND_OVER}\n\nThe reviewer's run printed \`50%\` and gave no verdict.`,
  html_url: 'https://github.com/acme/tool/issues/7#issuecomment-1',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

const FAKE_GH = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const call = args.join(' ');
const posted = join(__dirname, 'posted');
const print = (value) => {
  const jq = args.indexOf('--jq');
  const text = JSON.stringify(value);
  process.stdout.write(
    jq === -1 ? text : execFileSync('jq', ['-r', args[jq + 1]], { input: text, encoding: 'utf8' }),
  );
};
if (call.includes('/permission')) print({ permission: 'write' });
else if (call.includes('/comments')) {
  const first = ${JSON.stringify(COMMENT).replaceAll('`', '\\u0060')};
  const reply = existsSync(posted) ? [{ ...first, body: readFileSync(posted, 'utf8') }] : [];
  print([first, ...reply]);
} else if (call.includes('repos/acme/tool --jq .full_name')) print({ full_name: 'acme/tool' });
else if (call.startsWith('issue view')) {
  print({
    number: 7, title: 'Add a flag', body: 'Please add it.', state: 'OPEN',
    url: 'https://github.com/acme/tool/issues/7', labels: [{ name: 'status:needs-human' }],
  });
} else if (call.startsWith('label list')) print([{ name: 'status:blocked' }]);
else if (call.startsWith('issue comment')) appendFileSync(posted, readFileSync(0, 'utf8'));
else if (call.startsWith('issue edit')) appendFileSync(join(__dirname, 'edits'), call + '\\n');
else process.exit(1);
`;

const FAKE_NPX = `#!/bin/sh\nshift 2\nexec "${process.execPath}" "${CLI}" "$@"\n`;

test.each([
  ['retry', '--add-label status:todo'],
  ['guidance', '--add-label status:todo'],
  ['give-up', '--add-label status:blocked'],
])(
  'a user whose agent answers a hand-over with the %s command of the answer-hand-over skill gets the issue relabelled',
  async (action, relabelled) => {
    const root = await repository('git@github.com:acme/tool.git');
    const bin = await tempDir();
    await writeFile(join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
    await writeFile(join(bin, 'npx'), FAKE_NPX, { mode: 0o755 });
    const shell = (command: string) =>
      run('bash', ['-c', `PATH="${bin}:$PATH"\n${command}`], { cwd: root });
    const skill = await readFile(SKILL, 'utf8');
    const read = await shell(
      /printf '\{"action":"read".*hand-over/.exec(skill)![0].replace('<number>', '7'),
    );
    expect(read.code, read.stderr).toBe(0);
    const { handover, replies } = JSON.parse(read.stdout);
    const template = new RegExp(`\\{"action":"${action}".*?\\}(?=['\`\\n])`).exec(skill)![0];
    const answer = template
      .replace('<number>', '7')
      .replace('"<guidance>"', () => JSON.stringify(GUIDANCE))
      .replace('<expected>', () => JSON.stringify({ handover, replies }));
    const file = join(bin, 'answer.json');
    await writeFile(file, answer);
    const command = /npx -y next-issue@latest hand-over < <answer>/.exec(skill)![0];
    const result = await shell(command.replace('<answer>', () => `'${file}'`));

    expect(result.code, result.stderr).toBe(0);
    expect(await readFile(join(bin, 'edits'), 'utf8')).toContain(relabelled);
    if (action === 'guidance') {
      expect(await readFile(join(bin, 'posted'), 'utf8')).toBe(GUIDANCE);
    }
  },
);
