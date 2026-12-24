import { runAgent } from '../../src/worker/agents.mts';
import { Recorder } from '../../src/worker/observe.mts';

const cwd = process.env.AGENT_CWD!;
const recorder = await Recorder.create(cwd, undefined, undefined, () => undefined);
const result = await runAgent(recorder, {
  name: 'implementer',
  cwd,
  prompt: 'work',
  cli: 'claude',
  timeoutMs: Number(process.env.AGENT_TIMEOUT_MS),
}).then(
  ({ text }) => text,
  (error: Error) => error.message,
);
await recorder.close();
process.stdout.write(`${result}\n`);
