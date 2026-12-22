import { expect, test } from 'vitest';
import { message, parseJson } from '../src/shared/errors.mts';

test('the worker reads valid JSON and throws the given failure for invalid JSON', () => {
  expect(parseJson('{"a":1}', () => 'unused')).toStrictEqual({ a: 1 });
  expect(() => parseJson('{ oops', (error) => `bad file: ${message(error)}`)).toThrow(
    /^bad file: /,
  );
});
