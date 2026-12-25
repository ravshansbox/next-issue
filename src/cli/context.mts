import { loadContextConfig } from '../shared/config.mts';
import { message, parseJson } from '../shared/errors.mts';
import { prettyJson, sortKeys } from '../shared/files.mts';
import { detectRepo } from '../shared/git.mts';
import { currentRepo } from '../shared/github.mts';
import { isRecord } from '../shared/records.mts';
import { readStdin } from './input.mts';

function parseInput(raw: string): Record<string, unknown> {
  if (raw.trim() === '') {
    throw new Error('context takes one JSON object on standard input, such as {}');
  }
  const value = parseJson(raw, (error) => `context input is not valid JSON: ${message(error)}`);
  if (!isRecord(value) || Array.isArray(value)) {
    throw new Error('context input must be a JSON object, such as {}');
  }
  const fields = Object.keys(value);
  if (fields.length > 0) {
    throw new Error(`context input has an unknown field: ${fields[0]}`);
  }
  return value;
}

export async function contextText(root: string): Promise<string> {
  parseInput(await readStdin());
  const config = await loadContextConfig(root);
  const repo = await currentRepo(await detectRepo(root, config.remote));
  return prettyJson(
    sortKeys({
      root,
      remote: config.remote,
      host: repo.host,
      owner: repo.owner,
      name: repo.name,
      labels: config.labels,
    }),
  );
}
