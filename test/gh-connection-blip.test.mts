import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { setRetrySleep } from '../src/shared/gh.mts';
import { setLabel } from '../src/shared/labels.mts';
import { fakeClock } from './fake-clock.mts';
import { installGh } from './fake-gh.mts';
import { harness } from './harness.mts';
import { tempDir } from './temp-dir.mts';

beforeEach(() => setRetrySleep(fakeClock().sleep));
afterEach(() => setRetrySleep());

const LABELS = ['todo', 'in-progress', 'in-review', 'done', 'needs-human'];

test('a user whose connection drops for one gh call while an issue is in progress gets the issue done, not handed over', async (t) => {
  const dir = await tempDir();
  const dropped = join(dir, 'dropped');
  const known = JSON.stringify(LABELS.map((name) => ({ name: `status:${name}` })));
  await installGh(
    t,
    dir,
    `case "$*" in
  "api "*labels*) echo '${known}' ;;
  "issue view "*) echo '{"labels":[]}' ;;
  "issue edit "*"--add-label status:in-review"*)
    if [ ! -e "${dropped}" ]; then
      touch "${dropped}"
      echo "error connecting to api.github.com" >&2
      echo "check your internet connection or https://githubstatus.com" >&2
      exit 1
    fi ;;
  "issue edit "*) ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  const target = await harness(t);
  target.context.ports.setLabel = setLabel;

  const report = await target.run();

  expect(existsSync(dropped)).toBe(true);
  expect(report).toMatchObject({ outcome: 'done' });
});
