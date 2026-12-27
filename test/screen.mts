const ESCAPE = String.fromCharCode(27);

const TOKEN = new RegExp(
  [
    String.raw`${ESCAPE}\[([?]?)([\d;]*)([@-~])`,
    `${ESCAPE}([78c])`,
    String.raw`${ESCAPE}\[[?]?[\d;]*$`,
    `${ESCAPE}$`,
    String.raw`([\s\S])`,
  ].join('|'),
  'g',
);

export type Screen = { lines: string[]; scrolled: number; cursorShown: boolean };

export function screen(output: string, rows: number, columns: number): Screen {
  const blank = (): string[][] => Array.from({ length: rows }, () => []);
  let grid = blank();
  let main = grid;
  let row = 0;
  let column = 0;
  let saved = [0, 0];
  let scrolled = 0;
  let cursorShown = true;
  const down = (): void => {
    if (row < rows - 1) {
      row += 1;
      return;
    }
    grid.shift();
    grid.push([]);
    scrolled += 1;
  };
  const clamp = (value: number, limit: number): number => Math.max(0, Math.min(limit - 1, value));
  const erase = (from: number, to: number): void => {
    for (let index = from; index < to; index += 1) {
      grid[index] = [];
    }
  };
  const eraseLine = (mode: number): void => {
    const line = grid[row]!;
    if (mode === 0) {
      line.length = Math.min(line.length, column);
    } else if (mode === 1) {
      line.fill(' ', 0, column + 1);
    } else {
      grid[row] = [];
    }
  };
  const control = (mode: string, parameters: string, final: string): void => {
    const [first = 0, second = 0] = parameters.split(';').map(Number);
    const count = first || 1;
    if (final === 'h' || final === 'l') {
      if (mode === '?' && first === 25) {
        cursorShown = final === 'h';
      } else if (mode === '?' && [47, 1047, 1049].includes(first)) {
        if (final === 'h') {
          main = grid;
          saved = [row, column];
          grid = blank();
        } else {
          grid = main;
          [row, column] = saved as [number, number];
        }
      }
      return;
    }
    if (final === 'H' || final === 'f') {
      row = clamp(count - 1, rows);
      column = clamp((second || 1) - 1, columns);
    } else if (final === 'A' || final === 'F') {
      row = clamp(row - count, rows);
      column = final === 'F' ? 0 : column;
    } else if (final === 'B' || final === 'E') {
      row = clamp(row + count, rows);
      column = final === 'E' ? 0 : column;
    } else if (final === 'C') {
      column = clamp(column + count, columns);
    } else if (final === 'D') {
      column = clamp(column - count, columns);
    } else if (final === 'G') {
      column = clamp(count - 1, columns);
    } else if (final === 'd') {
      row = clamp(count - 1, rows);
    } else if (final === 'J') {
      if (first === 0) {
        eraseLine(0);
        erase(row + 1, rows);
      } else if (first === 1) {
        erase(0, row);
        eraseLine(1);
      } else if (first === 2) {
        erase(0, rows);
      }
    } else if (final === 'K') {
      eraseLine(first);
    } else if (final === 's') {
      saved = [row, column];
    } else if (final === 'u') {
      [row, column] = saved as [number, number];
    } else if (final !== 'm') {
      throw new Error(`screen: unsupported control sequence ${JSON.stringify(parameters + final)}`);
    }
  };
  for (const [, mode, parameters, final, short, character] of output.matchAll(TOKEN)) {
    if (final !== undefined) {
      control(mode!, parameters!, final);
    } else if (short === '7') {
      saved = [row, column];
    } else if (short === '8') {
      [row, column] = saved as [number, number];
    } else if (short === 'c') {
      grid = blank();
      row = 0;
      column = 0;
    } else if (character === '\r') {
      column = 0;
    } else if (character === '\n') {
      down();
    } else if (character !== undefined && character >= ' ') {
      if (column >= columns) {
        column = 0;
        down();
      }
      const line = grid[row]!;
      while (line.length < column) {
        line.push(' ');
      }
      line[column] = character;
      column += 1;
    }
  }
  const lines = grid.map((line) =>
    Array.from(line, (cell) => cell ?? ' ')
      .join('')
      .trimEnd(),
  );
  while (lines.length > 0 && lines.at(-1) === '') {
    lines.pop();
  }
  return { lines, scrolled, cursorShown };
}
