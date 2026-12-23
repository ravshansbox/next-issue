import { isRecord } from '../shared/records.mts';

export async function readStdin(): Promise<string> {
  process.stdin.setEncoding('utf8');
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  return raw;
}

export function fieldRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value) || Array.isArray(value)) {
    throw new Error(`${what} must be a JSON object`);
  }
  return value;
}

export function onlyFields(value: Record<string, unknown>, allowed: string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(`${what} has an unknown field: ${key}`);
    }
  }
}
