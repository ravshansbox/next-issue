import { createInterface } from 'node:readline/promises';

export async function confirm(question: string): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const lines = prompt[Symbol.asyncIterator]();
    prompt.setPrompt(`${question} (y/N) `);
    prompt.prompt();
    const answer = await lines.next();
    return answer.done !== true && ['y', 'yes'].includes(answer.value.trim().toLowerCase());
  } finally {
    prompt.close();
  }
}
