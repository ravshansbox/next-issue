import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { Cli } from '../src/shared/config.mts';
import { hunter } from '../src/worker/hunt.mts';
import { type Harness, harness, roles } from './harness.mts';

async function writeHuntInstructions(target: Harness, text: string): Promise<void> {
  const folder = join(target.context.repo.root, '.next-issue');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'hunt.md'), text);
}

function recordAgents(target: Harness): { cli: Cli; model: string | undefined }[] {
  const agents: { cli: Cli; model: string | undefined }[] = [];
  const { runAgent } = target.context.ports;
  target.context.ports.runAgent = async (recorder, request) => {
    agents.push({ cli: request.cli, model: request.model });
    return runAgent(recorder, request);
  };
  return agents;
}

test('a user who writes .next-issue/hunt.md after a hunt that filed nothing sees the hunter follow it at the next hunt on an unchanged base', async (t) => {
  const target = await harness(t);
  const watched = hunter(target.context);
  expect(await watched.hunt(1)).toBe(false);
  await writeHuntInstructions(target, 'Look only at the parser.\n');

  expect(await watched.hunt(1)).toBe(false);

  expect(roles(target)).toStrictEqual(['hunter', 'hunter']);
  expect(target.prompts[1]!.prompt).toMatch(/## Instructions\nLook only at the parser\./);
});

test('a user who sets models.hunter after a hunt that filed nothing sees the next hunt use that model on an unchanged base', async (t) => {
  const target = await harness(t);
  const agents = recordAgents(target);
  const watched = hunter(target.context);
  expect(await watched.hunt(1)).toBe(false);
  target.context.config.models = { ...target.context.config.models, hunter: 'claude:opus:high' };

  expect(await watched.hunt(1)).toBe(false);

  expect(agents.map((agent) => agent.model)).toStrictEqual([undefined, 'claude:opus:high']);
});

test('a user who sets models.default with no models.hunter after a hunt that filed nothing sees the next hunt use that model on an unchanged base', async (t) => {
  const target = await harness(t);
  const agents = recordAgents(target);
  const watched = hunter(target.context);
  expect(await watched.hunt(1)).toBe(false);
  target.context.config.models = { ...target.context.config.models, default: 'claude:opus:high' };

  expect(await watched.hunt(1)).toBe(false);

  expect(agents.map((agent) => agent.model)).toStrictEqual([undefined, 'claude:opus:high']);
});

test('a user who switches the CLI after a hunt that filed nothing sees the next hunt use that CLI on an unchanged base', async (t) => {
  const target = await harness(t);
  const agents = recordAgents(target);
  let cli: Cli = 'claude';
  target.context.claimCli = () => cli;
  const watched = hunter(target.context);
  expect(await watched.hunt(1)).toBe(false);
  cli = 'codex';

  expect(await watched.hunt(1)).toBe(false);

  expect(agents.map((agent) => agent.cli)).toStrictEqual(['claude', 'codex']);
});

test('a user with hunt.md and a hunter model who changes nothing after a hunt that filed nothing sees the next hunt skipped with no agent', async (t) => {
  const target = await harness(t, { config: { models: { hunter: 'claude:opus:high' } } });
  await writeHuntInstructions(target, 'Look only at the parser.\n');
  const watched = hunter(target.context);
  expect(await watched.hunt(1)).toBe(false);

  expect(await watched.hunt(2)).toBe(false);

  expect(roles(target)).toStrictEqual(['hunter']);
  expect(target.events.filter((record) => record.kind === 'hunt.skip')).toHaveLength(1);
});
