import { hasCode, message } from '../shared/errors.mts';
import { SilentWorker } from '../shared/worker-client.mts';
import { listenForStop, stopper } from './logs.mts';
import { statusInWorker } from './switch-run.mts';

const REFRESH_MS = 1_000;
const OPEN_SCREEN = '\x1b[?1049h\x1b[?25l';
const CLEAR_SCREEN = '\x1b[H\x1b[2J';
const CLOSE_SCREEN = '\x1b[?25h\x1b[?1049l';

async function snapshot(root: string): Promise<string> {
  try {
    return await statusInWorker(root);
  } catch (error) {
    if (error instanceof SilentWorker) {
      return `${message(error)}\n`;
    }
    throw error;
  }
}

function fitScreen(text: string): string {
  const { rows, columns } = process.stdout;
  const wrapped = new RegExp(`.{1,${columns || text.length}}`, 'g');
  return text
    .trimEnd()
    .split('\n')
    .flatMap((line) => line.match(wrapped) ?? [''])
    .slice(0, rows || undefined)
    .join('\n');
}

export async function watchStatus(
  root: string,
  print: (text: string) => Promise<void>,
): Promise<number> {
  const control = stopper(REFRESH_MS);
  let abandonRead: (() => void) | undefined;
  const unlisten = listenForStop(() => {
    control.stop();
    abandonRead?.();
  });
  try {
    await print(OPEN_SCREEN);
    while (!control.stopped) {
      const text = await new Promise<string | undefined>((resolve, reject) => {
        abandonRead = () => resolve(undefined);
        snapshot(root).then(resolve, reject);
      });
      if (text === undefined) {
        break;
      }
      await print(`${CLEAR_SCREEN}${fitScreen(text)}`);
      await control.pause();
    }
  } catch (error) {
    if (!control.stopped && !hasCode(error, 'EPIPE')) {
      throw error;
    }
  } finally {
    await print(CLOSE_SCREEN).catch(() => undefined);
    unlisten();
  }
  return 0;
}
