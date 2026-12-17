/// <reference types="node" />
import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@minecraft/server', () => ({ system: {} }));

import { copy } from '../src/capabilities/wire';

describe('capability JSON byte boundaries', () => {
  it.each([
    ['ASCII', { text: 'a'.repeat(4096), values: [1, true, null] }],
    ['escaped ASCII', '\u0000\n\t"\\\u007f'],
    ['two-byte', 'é'],
    ['three-byte', '漢'],
    ['astral', '😀'],
    ['Unicode keys', { '😀': 'aé漢😀' }],
    ['unpaired surrogates', '\ud800x\udfff'],
    ['late Unicode', 'a'.repeat(4096) + '😀'],
  ])('enforces the exact %s boundary', (_name, value) => {
    const encoded = JSON.stringify(value);
    const size = Buffer.byteLength(encoded, 'utf8');

    expect(copy(value, size)).toEqual(value);
    expect(copy(value, size + 1)).toEqual(value);
    expect(() => copy(value, size - 1)).toThrow('byte budget');
  });

  it('retains nested isolation', () => {
    const source = { nested: [{ value: 1 }] };
    const cloned = copy(source, 100);

    cloned.nested[0].value = 2;
    expect(source.nested[0].value).toBe(1);
  });

  it('rejects lossy values before accepting an ASCII payload', () => {
    for (const value of [undefined, NaN, Infinity, { omitted: undefined }, [undefined], { value: (): number => 1 }, { value: Symbol('x') }]) {
      expect(() => copy(value, Infinity)).toThrow('finite JSON');
    }

    const hole = Array<unknown>(1);

    expect(() => copy(hole, Infinity)).toThrow('finite JSON');
  });

  it('serializes user values only once', () => {
    let calls = 0;

    expect(copy({ toJSON(): { text: string } {
      calls++;

      return { text: 'ASCII' };
    } }, 100)).toEqual({ text: 'ASCII' });
    expect(calls).toBe(1);
  });
});
